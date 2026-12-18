/**
 * First-party `jwt()` sign + verify helpers with secure-by-default
 * algorithm discipline and time-claim validation.
 *
 * The framework refuses `alg: "none"` outright, requires an explicit algorithm
 * allowlist on the verifier (no implicit "any RS256" default), refuses
 * symmetric algorithms (`HS*`) when the key source is a JWK / JWKS URL
 * (the classic confused-deputy attack), refuses to issue tokens without an
 * `exp` claim or with an `exp` exceeding the construction-time
 * `maxLifetimeSeconds`, and validates `exp` / `nbf` / `iat` on every verify
 * (with optional `iss` / `aud` checks) — none of which can be silenced in
 * production under `secureDefaults`.
 *
 * Post-quantum ML-DSA signatures (FIPS 204, registered for JOSE by RFC 9964)
 * are supported as `ML-DSA-44` / `ML-DSA-65` / `ML-DSA-87`. Like every other
 * algorithm they are never accepted unless the allowlist names them, and they
 * need a runtime whose WebCrypto implements ML-DSA.
 *
 * Pair with the webhook HMAC helpers in `@daloyjs/core` for body-bound
 * authentication, and with the `requireScopes()` middleware for
 * scope-based authorization on top of a verified JWT.
 *
 * @since 0.21.0
 */

import { readNodeEnv } from "./internal-env.js";
import { WEAK_SECRET_STRINGS } from "./security.js";
import { assertTemporalClaims, TemporalClaimError } from "./time-claims.js";

/**
 * Post-quantum ML-DSA signature algorithms (FIPS 204) under their RFC 9964
 * JOSE names. The number is the parameter set: `ML-DSA-44`, `ML-DSA-65` and
 * `ML-DSA-87` target NIST security categories 2, 3 and 5. A verifier accepts
 * them only when its `algorithms` allowlist names them, and the runtime's
 * WebCrypto must implement ML-DSA (check with
 * `SubtleCrypto.supports("verify", "ML-DSA-65")` where available).
 *
 * @since 1.25.0
 */
export type MlDsaAlgorithm = "ML-DSA-44" | "ML-DSA-65" | "ML-DSA-87";

/**
 * Algorithms understood by the helper. SHA-1 / `none` are deliberately absent.
 * The {@link MlDsaAlgorithm} members are post-quantum signatures (since 1.25.0).
 */
export type JwtAlgorithm =
  | "HS256"
  | "HS384"
  | "HS512"
  | "RS256"
  | "RS384"
  | "RS512"
  | "PS256"
  | "PS384"
  | "PS512"
  | "ES256"
  | "ES384"
  | "ES512"
  | "EdDSA"
  | MlDsaAlgorithm;

const SYMMETRIC: ReadonlySet<JwtAlgorithm> = new Set(["HS256", "HS384", "HS512"]);

const ASYMMETRIC: ReadonlySet<JwtAlgorithm> = new Set([
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "ML-DSA-44",
  "ML-DSA-65",
  "ML-DSA-87",
]);

/**
 * Length, in base64url characters, of the raw FIPS 204 public key for each
 * ML-DSA parameter set (RFC 9964 Table 1: 1312, 1952 and 2592 bytes). Doubles
 * as the "is this algorithm ML-DSA" lookup.
 */
const ML_DSA_PUB_B64URL_LENGTH: Readonly<Partial<Record<JwtAlgorithm, number>>> = {
  "ML-DSA-44": 1750,
  "ML-DSA-65": 2603,
  "ML-DSA-87": 3456,
};

/** Length, in base64url characters, of the 32-byte ML-DSA seed (RFC 9964 §4). */
const ML_DSA_SEED_B64URL_LENGTH = 43;

const ALL_ALGS: ReadonlySet<string> = new Set([...SYMMETRIC, ...ASYMMETRIC]);

/**
 * Minimum byte length for an HS* HMAC secret. RFC 7518 §3.2
 * requires HS256 keys to be at least 256 bits (32 bytes). Apply the same
 * floor to HS384 / HS512 because shorter keys do not buy a meaningfully
 * stronger HMAC than HS256-with-a-256-bit-key.
 */
const MIN_HS_KEY_BYTES = 32;

/**
 * Minimum RSA modulus length (in bits) accepted for `RS*` / `PS*` JWT
 * algorithms. NIST SP 800-131A has disallowed RSA moduli shorter than
 * 2048 bits for signature generation/verification since 2014; the same
 * floor is called out in
 * [Snyk's encryption guidance](https://snyk.io/blog/symmetric-vs-asymmetric-encryption-python/)
 * ("undersized keys (fewer than 2048 bits) — which hackers can crack").
 * WebCrypto happily imports 1024-bit or smaller keys, so the framework
 * enforces the floor itself and refuses to import a weak key for either
 * signing or verification — issuing or accepting a JWT signed with a
 * 1024-bit RSA key is effectively a weak-signature footgun.
 */
const MIN_RSA_KEY_BITS = 2048;

/** Default lifetime cap when none is declared in development (`30d`). */
export const DEFAULT_JWT_MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

/** Structured error thrown by every JWT helper. */
export class JwtError extends Error {
  /** Stable machine-readable error code (e.g. `"alg_none_refused"`, `"weak_hs_secret"`). */
  readonly code: string;
  constructor(code: string, message: string) {
    super(`[${code}] ${message}`);
    this.name = "JwtError";
    this.code = code;
  }
}

/** Result of a successful verify. */
export interface JwtVerified {
  /** Decoded JOSE header (`alg`, `kid`, `typ`, ...). */
  readonly header: Record<string, unknown>;
  /** Decoded claims payload after signature and time-claim checks passed. */
  readonly payload: Record<string, unknown>;
}

/**
 * RFC 9964 "AKP" (Algorithm Key Pair) JSON Web Key carrying an ML-DSA key.
 * `alg` and `pub` are required on every key; `priv` is the 32-byte seed and
 * appears only on a signing key, never on a key handed to a verifier.
 *
 * @since 1.25.0
 */
export interface AkpJsonWebKey {
  /** Always `"AKP"`. */
  kty: "AKP";
  /** The ML-DSA parameter set this key belongs to. Required by RFC 9964 §3. */
  alg: MlDsaAlgorithm;
  /** Base64url of the raw FIPS 204 public key. */
  pub: string;
  /** Base64url of the 32-byte seed. Present only on a private (signing) key. */
  priv?: string;
  /** Key id used to select this key from a JWK Set. */
  kid?: string;
  /** Intended use (`"sig"`). */
  use?: string;
  /** Permitted operations (`"sign"`, `"verify"`). */
  key_ops?: string[];
  /** WebCrypto extractability flag, as emitted by `exportKey("jwk", ...)`. */
  ext?: boolean;
}

/**
 * Key material accepted by the signer/verifier. Imported keys must match the
 * selected algorithm's family, hash and curve. Every HMAC key format must meet
 * the 32-byte minimum, and every RSA key must have a 2048-bit modulus or larger.
 * ML-DSA keys are a `CryptoKey` or an {@link AkpJsonWebKey} whose `alg` equals
 * the JWT algorithm.
 */
export type JwtKeyMaterial = CryptoKey | Uint8Array | JsonWebKey | AkpJsonWebKey;

/** Options for {@link createJwtSigner}. */
export interface JwtSignerOptions {
  /** Signing algorithm. `"none"` is always refused. */
  alg: JwtAlgorithm;
  /** Signing key. HS* secrets shorter than 32 bytes and RSA keys under 2048 bits are refused. */
  key: JwtKeyMaterial;
  /**
   * Maximum allowed `exp - iat` window in seconds. Required: refuse-at-
   * construction when omitted so "default forever" is impossible.
   */
  maxLifetimeSeconds: number;
  /**
   * Opt-out flag for issuing tokens with no `exp` claim. Refused in
   * production under `secureDefaults` (a token that never expires is wrong
   * in every threat model).
   */
  acknowledgeNoExp?: boolean;
  /** Override the resolved environment (defaults to `NODE_ENV`). */
  env?: "production" | "development" | "test";
  /** Set `secureDefaults: false` to skip the production opt-out gate. */
  secureDefaults?: boolean;
  /** Optional extra header fields (`kid`, `typ`, ...). `alg` is always derived. `crit` is refused: no JWS extensions are supported, so a `crit` token could never verify. */
  header?: Record<string, unknown>;
  /**
   * Optional injectable clock returning **Unix seconds**. Used only as the
   * default `iat` when the payload omits one, so a test that pins time can
   * mint tokens whose `iat` matches the verifier's clock. Must return a
   * finite number; the wall clock is used when omitted.
   *
   * @since 1.18.0
   */
  now?: () => number;
}

/** Options for {@link createJwtVerifier}. */
export interface JwtVerifierOptions {
  /** Explicit allowlist — no implicit defaults. Must be non-empty. */
  algorithms: JwtAlgorithm[];
  /** Static key, or a per-token resolver that picks the key by `header.kid`. */
  key:
    | JwtKeyMaterial
    | ((header: Record<string, unknown>) => JwtKeyMaterial | Promise<JwtKeyMaterial>);
  /** Optional issuer (string or allowlist). */
  issuer?: string | string[];
  /**
   * Expected audience (string or allowlist). Required in production unless
   * {@link JwtVerifierOptions.allowAnyAudience} is set.
   */
  audience?: string | string[];
  /**
   * Accept tokens without checking their `aud` claim. In production a verifier
   * with no `audience` is refused, because it accepts every token the issuer
   * signs for any other app or tenant. Set this only for a single-tenant
   * private identity provider that issues tokens for this API alone.
   * @since 1.5.4
   */
  allowAnyAudience?: boolean;
  /**
   * Environment used for the production-only audience requirement. Defaults to
   * `NODE_ENV`; pass the App's `env` when `NODE_ENV` is not set.
   * @since 1.5.4
   */
  env?: "development" | "production" | "test";
  /** Clock skew tolerance applied to `exp` / `nbf` / `iat`. Default `0`. */
  clockSkewSeconds?: number;
  /**
   * Refuse-to-construct when the algorithm allowlist mixes symmetric (`HS*`)
   * with a JWK / JWKS-shaped resolver. Default: `true`. This closes the
   * documented confused-deputy attack class where a verifier configured for
   * RS256 + JWK silently accepts an HS256 token signed with the public key.
   */
  refuseSymmetricWithJwk?: boolean;
  /**
   * Optional revocation / blocklist hook. Invoked after signature and
   * temporal/issuer/audience checks have passed, receiving the verified
   * `{ header, payload }`. Return `true` (or a promise resolving to `true`)
   * to reject the token with `JwtError("token_revoked", …)` — typically by
   * looking up the token's `jti` (or `sub` for global logout) in a Redis
   * blocklist or database. Closes the well-documented "Fastify does not
   * offer JWT blocklisting" gap called out in
   * [Snyk's framework comparison](https://snyk.io/blog/comparing-node-js-web-frameworks/),
   * without forcing `@daloyjs/core` to ship a runtime dependency — the
   * caller owns the storage layer. The hook runs last so a revoked token
   * with a tampered signature is still rejected as `invalid_signature`,
   * never `token_revoked` (which would leak the existence of the `jti`).
   */
  isRevoked?: (verified: JwtVerified) => boolean | Promise<boolean>;
  /**
   * Maximum accepted token lifetime in seconds, enforced at verification
   * time as `exp - (iat ?? now) <= maxLifetimeSeconds`. Mirrors the signer-
   * side {@link JwtSignerOptions.maxLifetimeSeconds} requirement: without it,
   * a verifier accepts any validly-signed token no matter how long it lives
   * (a 100-year token issued by a misconfigured or compromised signer of the
   * same key would verify). Tokens with no `exp` are also rejected when this
   * is set. Optional — left unset for callers that deliberately accept
   * externally-issued long-lived tokens (e.g. refresh tokens verified by a
   * dedicated endpoint).
   *
   * @since 1.1.0
   */
  maxLifetimeSeconds?: number;
  /**
   * Optional injectable clock returning **Unix seconds** (not milliseconds),
   * matching the `exp` / `nbf` / `iat` claims it is compared against. Lets a
   * test suite that pins time verify tokens it minted under the same pinned
   * clock. Must be a function; the wall clock is used when omitted.
   */
  now?: () => number;
}

interface ResolvedSigner {
  alg: JwtAlgorithm;
  key: CryptoKey;
  maxLifetimeSeconds: number;
  allowNoExp: boolean;
  header: Record<string, unknown>;
}

interface ResolvedVerifier {
  algorithms: ReadonlySet<JwtAlgorithm>;
  resolveKey: (header: Record<string, unknown>) => Promise<CryptoKey>;
  issuers: ReadonlySet<string> | null;
  audiences: ReadonlySet<string> | null;
  clockSkewSeconds: number;
  isRevoked: ((verified: JwtVerified) => boolean | Promise<boolean>) | null;
  maxLifetimeSeconds: number | null;
  now: () => number;
}

const wallClockSeconds = (): number => Math.floor(Date.now() / 1000);

/** Validate an optional injected clock at construction; defaults to the wall clock in Unix seconds. */
function resolveClock(now: (() => number) | undefined, where: string): () => number {
  if (now === undefined) return wallClockSeconds;
  if (typeof now !== "function") {
    throw new JwtError("invalid_options", `${where}: now must be a function returning Unix seconds.`);
  }
  return now;
}

/** Read the clock, refusing a non-finite value so a broken clock can never mint an un-expiring token. */
function readClock(clock: () => number, where: string): number {
  const value = clock();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new JwtError("invalid_clock", `${where}: now() must return a finite number of Unix seconds.`);
  }
  return value;
}

function getCrypto(): Crypto {
  const c: Crypto | undefined = (globalThis as unknown as { crypto?: Crypto }).crypto;
  if (!c?.subtle) {
    throw new JwtError(
      "no_webcrypto",
      "jwt(): WebCrypto SubtleCrypto API is unavailable on this runtime."
    );
  }
  return c;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/=+$/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function b64urlDecode(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) {
    throw new JwtError("invalid_token", "JWT segment is not base64url.");
  }
  // Reject non-canonical encodings: a trailing char whose unused low bits are
  // set decodes to the same bytes as the canonical one, which would let a
  // tampered signature segment still verify (signature malleability).
  const rem = input.length % 4;
  if (rem !== 0) {
    const last = B64URL_ALPHABET.indexOf(input[input.length - 1]!);
    if (rem === 1 || (last & (rem === 2 ? 0x0f : 0x03)) !== 0) {
      throw new JwtError("invalid_token", "JWT segment is not canonical base64url.");
    }
  }
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = rem === 0 ? "" : "=".repeat(4 - rem);
  const bin = atob(padded + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const ENC = new TextEncoder();
const DEC = new TextDecoder();

/**
 * Deepest `{`/`[` nesting accepted in a JWT header or payload. Real tokens
 * nest a handful of levels (`realm_access.roles`, `cnf.jwk`); 32 leaves room.
 */
const MAX_JWT_JSON_DEPTH = 32;

/**
 * Reject JSON text nested deeper than {@link MAX_JWT_JSON_DEPTH} before it
 * reaches `JSON.parse`. The header and payload are parsed ahead of the
 * signature check, so this text comes from anyone who can send a request.
 * Bounding it keeps a pathological document away from the engine's parser
 * (see CVE-2026-143945 in Node.js 26 before 26.15.1), the same rule request
 * bodies already get from `jsonMaxDepth`. One pass, no allocation.
 *
 * @param text - Decoded header or payload text.
 * @param part - Which segment, for the error message.
 * @throws {JwtError} `invalid_token` when the nesting is too deep.
 */
function assertShallowJwtJson(text: string, part: "header" | "payload"): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c /* \ */) escaped = true;
      else if (c === 0x22 /* " */) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (++depth > MAX_JWT_JSON_DEPTH) {
        throw new JwtError("invalid_token", `jwt(): ${part} is nested too deeply.`);
      }
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) depth--;
  }
}

// JWT header/payload are attacker-controlled. Native JSON.parse already
// assigns `__proto__` as an own property rather than mutating the prototype
// chain, but the parsed objects often flow into user code that may do
// `Object.assign({}, claims)` or similar — which would re-propagate
// `constructor` / `prototype` keys. Strip those keys defensively at parse
// time. See https://www.aikido.dev/blog/prevent-prototype-pollution.
const JWT_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function jwtJsonReviver(key: string, value: unknown): unknown {
  if (JWT_FORBIDDEN_KEYS.has(key)) return undefined;
  return value;
}

function isJsonObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isJsonWebKey(v: unknown): v is JsonWebKey {
  return isJsonObject(v) && typeof (v as { kty?: unknown }).kty === "string";
}

function isCryptoKey(v: unknown): v is CryptoKey {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as { type?: unknown }).type === "string" &&
    typeof (v as { algorithm?: unknown }).algorithm === "object"
  );
}

/** Upper bound for `clockSkewSeconds` (5 minutes). */
const MAX_CLOCK_SKEW_SECONDS = 300;

const WEAK_HS_PLACEHOLDERS = new Set(WEAK_SECRET_STRINGS.map((s) => s.toLowerCase()));

/**
 * Why an HS* key that passed the length check is still guessable, or
 * `undefined` when it looks random. Length alone lets 32 zero bytes or
 * `"changeme"` repeated four times through.
 */
function weakHsKeyReason(key: Uint8Array): string | undefined {
  const n = key.byteLength;
  // Shortest period p such that the key is one p-byte unit repeated.
  for (let p = 1; p <= 16 && p < n; p++) {
    let repeats = true;
    for (let i = p; i < n; i++) {
      if (key[i] !== key[i - p]) {
        repeats = false;
        break;
      }
    }
    if (repeats) {
      const unit = new TextDecoder().decode(key.subarray(0, p)).toLowerCase();
      return p === 1
        ? "a single repeated byte"
        : WEAK_HS_PLACEHOLDERS.has(unit)
          ? `the placeholder "${unit}" repeated`
          : `a ${p}-byte pattern repeated`;
    }
  }
  const text = new TextDecoder().decode(key).toLowerCase();
  if (WEAK_HS_PLACEHOLDERS.has(text)) return "a well-known placeholder";
  if (new Set(key).size < 8) return "fewer than 8 distinct byte values";
  return undefined;
}

/**
 * Refuse, in production, an HS* key that meets the length floor but is
 * guessable (repeated byte or pattern, a known placeholder, very low variety).
 * Anyone who guesses it can forge tokens.
 * @throws JwtError (`weak_hs_secret`).
 * @internal
 */
function assertStrongHsKey(key: Uint8Array, production: boolean, owner: string): void {
  if (!production) return;
  const reason = weakHsKeyReason(key);
  if (reason !== undefined) {
    throw new JwtError(
      "weak_hs_secret",
      `${owner}: the HS* secret is ${reason}, so anyone who guesses it can forge tokens. ` +
        `Use a random value, e.g. \`openssl rand -base64 48\`, loaded from a secret manager.`,
    );
  }
}

/**
 * Refuse a production verifier that would accept tokens for any audience.
 * @throws JwtError (`invalid_options`) when `production` is true, no
 *   `audience` is set, and `allowAnyAudience` is not `true`.
 * @internal
 */
export function assertAudienceConfigured(
  opts: { audience?: string | string[]; allowAnyAudience?: boolean },
  production: boolean,
  owner: string,
): void {
  if (!production || opts.allowAnyAudience === true) return;
  const aud = opts.audience;
  if (aud === undefined || (Array.isArray(aud) && aud.length === 0) || aud === "") {
    throw new JwtError(
      "invalid_options",
      `${owner}: no audience is set, so in production it would accept every token the issuer ` +
        `signs for any other application or tenant. Set audience to this API's identifier, or ` +
        `pass allowAnyAudience: true if the identity provider issues tokens only for this API.`,
    );
  }
}

function isProductionEnv(env: JwtSignerOptions["env"]): boolean {
  if (env === "production") return true;
  if (env === "development" || env === "test") return false;
  return readNodeEnv() === "production";
}

function algParams(alg: JwtAlgorithm): {
  name: string;
  hash?: string;
  namedCurve?: string;
  saltLength?: number;
} {
  switch (alg) {
    case "HS256":
      return { name: "HMAC", hash: "SHA-256" };
    case "HS384":
      return { name: "HMAC", hash: "SHA-384" };
    case "HS512":
      return { name: "HMAC", hash: "SHA-512" };
    case "RS256":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    case "RS384":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" };
    case "RS512":
      return { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" };
    case "PS256":
      return { name: "RSA-PSS", hash: "SHA-256", saltLength: 32 };
    case "PS384":
      return { name: "RSA-PSS", hash: "SHA-384", saltLength: 48 };
    case "PS512":
      return { name: "RSA-PSS", hash: "SHA-512", saltLength: 64 };
    case "ES256":
      return { name: "ECDSA", hash: "SHA-256", namedCurve: "P-256" };
    case "ES384":
      return { name: "ECDSA", hash: "SHA-384", namedCurve: "P-384" };
    case "ES512":
      return { name: "ECDSA", hash: "SHA-512", namedCurve: "P-521" };
    case "EdDSA":
      return { name: "Ed25519" };
    case "ML-DSA-44":
    case "ML-DSA-65":
    case "ML-DSA-87":
      // WebCrypto names the algorithm after the parameter set, so a key for
      // one set can never satisfy assertKeyPolicy() for another.
      return { name: alg };
  }
}

/**
 * True for a canonical, unpadded base64url string of exactly `length`
 * characters. Canonical means the unused low bits of the final character are
 * zero, so each byte string has exactly one accepted spelling.
 */
function isB64urlOfLength(value: unknown, length: number): boolean {
  if (typeof value !== "string" || value.length !== length || !/^[A-Za-z0-9_-]+$/.test(value)) {
    return false;
  }
  const rem = length % 4;
  if (rem === 0) return true;
  if (rem === 1) return false;
  const last = B64URL_ALPHABET.indexOf(value[length - 1]!);
  return (last & (rem === 2 ? 0x0f : 0x03)) === 0;
}

/**
 * Validate an ML-DSA JWK against RFC 9964 before WebCrypto sees it, so the
 * outcome does not depend on how strict a given runtime's importer is.
 * `kty` must be `"AKP"`; `alg` is required and must equal the JWT algorithm
 * (the AKP key type is shared by other algorithms, so this is what binds the
 * key to ML-DSA and to one parameter set); `pub` must be canonical base64url
 * of the exact length for that set; a verification key must not carry `priv`;
 * a signing key's `priv` must be the canonical base64url 32-byte seed.
 * Messages never echo JWK values.
 * @throws JwtError (`invalid_key` or `key_algorithm_mismatch`).
 * @internal
 */
function assertAkpJwk(
  alg: JwtAlgorithm,
  pubLength: number,
  jwk: JsonWebKey,
  usage: "sign" | "verify",
): void {
  const k = jwk as { kty?: unknown; alg?: unknown; pub?: unknown; priv?: unknown };
  if (k.kty !== "AKP") {
    throw new JwtError("invalid_key", `jwt(): ${alg} needs an RFC 9964 JWK with kty "AKP".`);
  }
  if (k.alg !== alg) {
    throw new JwtError(
      "key_algorithm_mismatch",
      `jwt(): the AKP JWK must declare alg "${alg}" (RFC 9964 §3 requires alg on every AKP key).`,
    );
  }
  if (!isB64urlOfLength(k.pub, pubLength)) {
    throw new JwtError(
      "invalid_key",
      `jwt(): the AKP JWK's pub is not a base64url ${alg} public key of the expected length.`,
    );
  }
  if (usage === "verify") {
    if (k.priv !== undefined) {
      throw new JwtError(
        "invalid_key",
        `jwt(): a ${alg} verification key must not carry priv; publish and load the public key only.`,
      );
    }
  } else if (!isB64urlOfLength(k.priv, ML_DSA_SEED_B64URL_LENGTH)) {
    throw new JwtError(
      "invalid_key",
      `jwt(): a ${alg} signing JWK needs priv set to the base64url 32-byte seed (RFC 9964 §4).`,
    );
  }
}

/**
 * Import a validated ML-DSA JWK, turning WebCrypto's failures into
 * {@link JwtError}s: `unsupported_alg` when the runtime has no ML-DSA, and
 * `invalid_key` for anything else the importer refuses.
 * @internal
 */
async function importAkpJwk(
  alg: JwtAlgorithm,
  jwk: JsonWebKey,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  try {
    return await getCrypto().subtle.importKey("jwk", jwk, { name: alg }, false, [usage]);
  } catch (err) {
    if ((err as { name?: unknown } | null)?.name === "NotSupportedError") {
      throw new JwtError(
        "unsupported_alg",
        `jwt(): ${alg} is not available on this runtime: its WebCrypto does not implement ML-DSA. ` +
          "Run on a runtime that does, or keep this verifier on a classical algorithm.",
      );
    }
    throw new JwtError("invalid_key", `jwt(): the runtime refused the ${alg} JWK.`);
  }
}

async function importKey(
  alg: JwtAlgorithm,
  material: JwtKeyMaterial,
  usage: "sign" | "verify"
): Promise<CryptoKey> {
  const params = algParams(alg);
  const c = getCrypto();
  if (isCryptoKey(material)) {
    assertKeyPolicy(alg, material);
    return material;
  }
  if (material instanceof Uint8Array) {
    if (!SYMMETRIC.has(alg)) {
      throw new JwtError(
        "invalid_key",
        `jwt(): raw byte keys are only supported for HS256/HS384/HS512; got ${alg}.`
      );
    }
    // Refuse HS-shaped secrets shorter than 32 bytes (256 bits).
    // RFC 7518 §3.2 requires HS256 keys to be "of the same size as the hash
    // output (for instance, 256 bits for HS256)" — anything shorter is a
    // known-weak HMAC key that turns the signature into the bottleneck.
    if (material.byteLength < MIN_HS_KEY_BYTES) {
      throw new JwtError(
        "weak_hs_secret",
        `jwt(): ${alg} secret must be at least ${MIN_HS_KEY_BYTES} bytes (RFC 7518 §3.2); got ${material.byteLength}.`
      );
    }
    return c.subtle.importKey(
      "raw",
      material as BufferSource,
      { name: "HMAC", hash: params.hash! },
      false,
      [usage]
    );
  }
  if (isJsonWebKey(material)) {
    const mlDsaPubLength = ML_DSA_PUB_B64URL_LENGTH[alg];
    if (mlDsaPubLength !== undefined) {
      assertAkpJwk(alg, mlDsaPubLength, material, usage);
      const imported = await importAkpJwk(alg, material, usage);
      assertKeyPolicy(alg, imported);
      return imported;
    }
    const importAlgorithm =
      params.name === "HMAC"
        ? { name: "HMAC", hash: params.hash! }
        : params.name === "ECDSA"
          ? { name: "ECDSA", namedCurve: params.namedCurve! }
          : params.name === "RSA-PSS"
            ? { name: "RSA-PSS", hash: params.hash! }
            : params.name === "RSASSA-PKCS1-v1_5"
              ? { name: "RSASSA-PKCS1-v1_5", hash: params.hash! }
              : { name: "Ed25519" };
    let imported: CryptoKey;
    try {
      imported = await c.subtle.importKey("jwk", material, importAlgorithm, false, [usage]);
    } catch {
      // A JWK of another key type (an RFC 9964 "AKP" key selected by an ES256
      // token, an RSA key by an EdDSA token) makes WebCrypto throw a raw
      // DOMException. Report it as a JwtError that never echoes JWK values.
      throw new JwtError(
        "invalid_key",
        `jwt(): the runtime refused the JWK for ${alg}; its key type, curve or usage does not fit the algorithm.`,
      );
    }
    assertKeyPolicy(alg, imported);
    return imported;
  }
  throw new JwtError("invalid_key", "jwt(): unsupported key material.");
}

/** Bound on the per-verifier resolver-JWK import cache (LRU). */
const MAX_JWK_MATERIAL_CACHE_ENTRIES = 64;
/** JWKs whose canonical form exceeds this many characters are not cached. */
const MAX_JWK_CACHE_ID_LENGTH = 16_384;

/**
 * Canonical cache id for a resolver-supplied JWK: the algorithm plus every
 * JWK member (sorted keys), so any difference that could change the import
 * result (key material, `key_ops`, `use`, `alg`, `ext`) yields a new id.
 * Returns `undefined`, meaning "do not cache", for members that are not
 * strings, booleans, or string arrays, for oversized keys, and for objects
 * that are not plain (a class instance or `Object.create(jwk)`): WebCrypto
 * reads inherited members too, so an id built from own members alone would
 * be shared by different keys. Non-enumerable own members are part of the id
 * for the same reason.
 */
function jwkMaterialCacheId(alg: JwtAlgorithm, jwk: JsonWebKey): string | undefined {
  const proto: unknown = Object.getPrototypeOf(jwk);
  if (proto !== Object.prototype && proto !== null) return undefined;
  const record = jwk as Record<string, unknown>;
  const entries: [string, unknown][] = [];
  for (const name of Object.getOwnPropertyNames(record).sort()) {
    const value = record[name];
    if (value === undefined) continue;
    const ok =
      typeof value === "string" ||
      typeof value === "boolean" ||
      (Array.isArray(value) && value.every((item) => typeof item === "string"));
    if (!ok) return undefined;
    entries.push([name, value]);
  }
  const id = JSON.stringify([alg, entries]);
  return id.length > MAX_JWK_CACHE_ID_LENGTH ? undefined : id;
}

function assertKeyPolicy(alg: JwtAlgorithm, key: CryptoKey): void {
  const params = algParams(alg);
  const algorithm = key.algorithm as KeyAlgorithm & {
    hash?: KeyAlgorithm;
    namedCurve?: string;
    length?: number;
  };
  if (
    algorithm.name !== params.name ||
    (params.hash !== undefined && params.name !== "ECDSA" && algorithm.hash?.name !== params.hash) ||
    (params.namedCurve !== undefined && algorithm.namedCurve !== params.namedCurve)
  ) {
    throw new JwtError(
      "key_algorithm_mismatch",
      `jwt(): key algorithm does not match ${alg}; the key family, hash and curve must match the declared JWT algorithm.`
    );
  }
  if (params.name === "HMAC" && (!Number.isFinite(algorithm.length) || algorithm.length! < MIN_HS_KEY_BYTES * 8)) {
    throw new JwtError(
      "weak_hs_secret",
      `jwt(): ${alg} secret must be at least ${MIN_HS_KEY_BYTES} bytes (RFC 7518 §3.2).`
    );
  }
  assertRsaModulusFloor(alg, key);
}

/**
 * Refuse RSA keys whose modulus is shorter than {@link MIN_RSA_KEY_BITS}.
 * Only applies to `RS*` / `PS*` algorithms — non-RSA keys are ignored. The
 * imported `CryptoKey.algorithm` for any RSA key carries a numeric
 * `modulusLength`; when WebCrypto reports a length below the floor we
 * refuse the key for both signing and verification.
 */
function assertRsaModulusFloor(alg: JwtAlgorithm, key: CryptoKey): void {
  const params = algParams(alg);
  if (params.name !== "RSASSA-PKCS1-v1_5" && params.name !== "RSA-PSS") return;
  const algorithm = key.algorithm as { modulusLength?: unknown };
  const modulusLength = algorithm?.modulusLength;
  if (typeof modulusLength !== "number" || !Number.isFinite(modulusLength)) return;
  if (modulusLength < MIN_RSA_KEY_BITS) {
    throw new JwtError(
      "weak_rsa_key",
      `jwt(): ${alg} key modulus must be at least ${MIN_RSA_KEY_BITS} bits (NIST SP 800-131A); got ${modulusLength}.`
    );
  }
}

function buildSignAlgorithm(alg: JwtAlgorithm): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
  const params = algParams(alg);
  if (params.name === "RSA-PSS") return { name: "RSA-PSS", saltLength: params.saltLength! };
  if (params.name === "ECDSA") return { name: "ECDSA", hash: params.hash! };
  if (params.name === "Ed25519") return { name: "Ed25519" };
  return { name: params.name };
}

/**
 * Create a JWT signer locked to one algorithm + key. The returned `sign()`
 * function refuses payloads without an `exp` claim (unless
 * `acknowledgeNoExp: true` was set at construction outside production) and
 * refuses payloads whose `exp - (iat | now)` exceeds `maxLifetimeSeconds`.
 * Imported keys must match the algorithm's family, hash and curve; HMAC and
 * RSA strength floors apply to CryptoKey and JWK inputs as well as raw bytes.
 * An ML-DSA signer takes a `CryptoKey` or an {@link AkpJsonWebKey} with the
 * 32-byte seed in `priv`; its tokens are several kilobytes, too large for a
 * cookie.
 *
 * @param opts - Algorithm, key, and lifetime policy; see {@link JwtSignerOptions}.
 * @returns An object whose `sign(payload)` resolves to the compact JWS string.
 * @throws {JwtError} for `alg: "none"`, unknown algorithms, weak keys, a
 *   missing/invalid `maxLifetimeSeconds`, or `acknowledgeNoExp` in production.
 *   `sign()` also rejects imported keys that violate algorithm or strength policy,
 *   rejects with `unsupported_alg` when the runtime's WebCrypto has no ML-DSA, and
 *   with `invalid_key` (never a raw `DOMException`) for a JWK or CryptoKey the
 *   runtime cannot sign with.
 * @since 0.21.0
 */
export function createJwtSigner(opts: JwtSignerOptions): {
  sign(payload: Record<string, unknown>): Promise<string>;
} {
  if (!opts || typeof opts !== "object") {
    throw new JwtError("invalid_options", "jwt(): signer options object is required.");
  }
  const { alg } = opts;
  if ((alg as unknown) === "none") {
    throw new JwtError(
      "alg_none_refused",
      'jwt(): alg "none" is refused — it disables signature verification, so anyone could forge a ' +
        'token by setting the header alg to "none" (the classic JWT signature-stripping / algorithm-' +
        "confusion attack). Choose a real signing algorithm such as HS256 (shared secret) or " +
        "RS256 / ES256 (key pair). See https://daloyjs.dev/docs/security/secure-defaults-enforcement."
    );
  }
  if (!ALL_ALGS.has(alg)) {
    throw new JwtError(
      "invalid_alg",
      `jwt(): unknown algorithm "${String(alg)}". Allowed: ${[...ALL_ALGS].sort().join(", ")}.`
    );
  }
  if (
    SYMMETRIC.has(alg) &&
    opts.key instanceof Uint8Array &&
    opts.key.byteLength < MIN_HS_KEY_BYTES
  ) {
    throw new JwtError(
      "weak_hs_secret",
      `jwt(): ${alg} secret must be at least ${MIN_HS_KEY_BYTES} bytes (RFC 7518 §3.2); got ${opts.key.byteLength}.`
    );
  }
  if (SYMMETRIC.has(alg) && opts.key instanceof Uint8Array) {
    assertStrongHsKey(opts.key, isProductionEnv(opts.env), "createJwtSigner()");
  }
  if (
    typeof opts.maxLifetimeSeconds !== "number" ||
    !Number.isFinite(opts.maxLifetimeSeconds) ||
    opts.maxLifetimeSeconds <= 0
  ) {
    throw new JwtError(
      "missing_max_lifetime",
      "jwt(): maxLifetimeSeconds is required and must be a positive number — a token that never expires is wrong in every threat model."
    );
  }
  if (
    opts.acknowledgeNoExp === true &&
    isProductionEnv(opts.env) &&
    opts.secureDefaults !== false
  ) {
    throw new JwtError(
      "ack_no_exp_refused_in_production",
      "jwt(): acknowledgeNoExp: true is refused in production under secureDefaults — every issued JWT must carry an exp claim."
    );
  }

  // The verifier refuses any `crit` header per RFC 7515 §4.1.11 (no JWS
  // extensions are supported), so the signer must never emit one either —
  // otherwise it would mint tokens its own verifier rejects. Checked
  // synchronously at construction like every other signer option.
  const extraHeader = opts.header && isJsonObject(opts.header) ? { ...opts.header } : {};
  if ("crit" in extraHeader) {
    throw new JwtError(
      "unsupported_crit",
      "jwt(): header.crit is refused — this implementation supports no JWS extensions, so a crit token could never verify."
    );
  }
  const clock = resolveClock(opts.now, "createJwtSigner()");

  const resolved: Promise<ResolvedSigner> = (async () => {
    const key = await importKey(alg, opts.key, "sign");
    return {
      alg,
      key,
      maxLifetimeSeconds: opts.maxLifetimeSeconds,
      allowNoExp: opts.acknowledgeNoExp === true,
      header: extraHeader,
    };
  })();

  return {
    async sign(payload: Record<string, unknown>): Promise<string> {
      if (!isJsonObject(payload)) {
        throw new JwtError("invalid_payload", "jwt().sign(): payload must be a plain object.");
      }
      const r = await resolved;
      const now = readClock(clock, "jwt().sign()");
      const iat = typeof payload.iat === "number" ? payload.iat : now;
      const expRaw = payload.exp;
      if (expRaw === undefined) {
        if (!r.allowNoExp) {
          throw new JwtError(
            "missing_exp",
            "jwt().sign(): payload is missing the exp claim. Set payload.exp = unix seconds, or construct the signer with acknowledgeNoExp: true outside production."
          );
        }
      } else {
        if (typeof expRaw !== "number" || !Number.isFinite(expRaw)) {
          throw new JwtError(
            "invalid_exp",
            "jwt().sign(): payload.exp must be a finite number of seconds since the Unix epoch."
          );
        }
        const lifetime = expRaw - iat;
        if (lifetime > r.maxLifetimeSeconds) {
          throw new JwtError(
            "exp_exceeds_max_lifetime",
            `jwt().sign(): payload.exp - iat (${lifetime}s) exceeds maxLifetimeSeconds (${r.maxLifetimeSeconds}s).`
          );
        }
        if (lifetime <= 0) {
          throw new JwtError(
            "exp_in_past",
            "jwt().sign(): payload.exp must be strictly greater than iat."
          );
        }
      }
      const header = { ...r.header, alg: r.alg, typ: "JWT" };
      const headerB64 = b64urlEncode(ENC.encode(JSON.stringify(header)));
      const payloadB64 = b64urlEncode(ENC.encode(JSON.stringify(payload)));
      const signingInput = `${headerB64}.${payloadB64}`;
      const subtle = getCrypto().subtle;
      let sig: Uint8Array;
      try {
        sig = new Uint8Array(
          await subtle.sign(buildSignAlgorithm(r.alg), r.key, ENC.encode(signingInput) as BufferSource)
        );
      } catch {
        // e.g. a public or verify-only CryptoKey handed to the signer.
        throw new JwtError("invalid_key", `jwt().sign(): the runtime could not sign with this ${r.alg} key.`);
      }
      return `${signingInput}.${b64urlEncode(sig)}`;
    },
  };
}

function looksLikeJwkSource(key: JwtVerifierOptions["key"]): boolean {
  if (typeof key === "function") return true; // resolver — assume JWKS
  return isJsonWebKey(key);
}

function normalizeStringSet(value: string | string[] | undefined): ReadonlySet<string> | null {
  if (value === undefined) return null;
  const arr = typeof value === "string" ? [value] : value;
  if (!Array.isArray(arr) || arr.length === 0) {
    throw new JwtError(
      "invalid_string_set",
      "jwt(): issuer/audience option must be a non-empty string or string[]."
    );
  }
  for (const v of arr) {
    if (typeof v !== "string" || v.length === 0) {
      throw new JwtError(
        "invalid_string_set",
        "jwt(): issuer/audience entries must be non-empty strings."
      );
    }
  }
  return new Set(arr);
}

/**
 * Create a JWT verifier locked to an explicit algorithm allowlist. Validates
 * `exp` / `nbf` / `iat` on every call (clock skew configurable). Refuses
 * `alg: "none"` and any token whose header `alg` is not in the allowlist;
 * refuses-at-construction when a symmetric algorithm (`HS*`) is mixed with
 * a JWK / JWKS-shaped key source (the documented confused-deputy attack).
 * Imported keys must match the algorithm's family, hash and curve; HMAC and
 * RSA strength floors apply to CryptoKey and JWK inputs as well as raw bytes.
 * JWKs returned by a `key` resolver are imported once and cached per verifier
 * (bounded LRU, 64 entries) under their algorithm plus full JWK content, so a
 * cached key is reused only when the resolver returns identical material;
 * a rotated key under the same `kid` is always re-imported. Only plain
 * objects are cached; a class instance or an object with inherited JWK
 * members is imported on every call.
 * ML-DSA (`ML-DSA-44` / `-65` / `-87`) is accepted only when listed in
 * `algorithms`; its JWKs must be RFC 9964 "AKP" keys whose `alg` equals the
 * token's algorithm, with a canonical base64url `pub` of the exact length for
 * that parameter set.
 *
 * @param opts - Allowlist, key source, and claim checks; see {@link JwtVerifierOptions}.
 * @returns An object whose `verify(token)` resolves to the decoded
 *   {@link JwtVerified} or rejects with {@link JwtError}.
 * @throws {JwtError} at construction for an empty/invalid allowlist, `"none"`
 *   in the allowlist, weak HS* secrets, HS* mixed with a JWK source, or (in
 *   production, per `env` or `NODE_ENV`) no `audience` without
 *   `allowAnyAudience: true`. `verify()` also rejects imported keys that
 *   violate algorithm or strength policy, rejects with `unsupported_alg`
 *   when an ML-DSA key is needed but the runtime's WebCrypto has no ML-DSA,
 *   and with `invalid_key` (never a raw `DOMException`) when a JWK's key
 *   type does not fit the token's algorithm.
 * @since 0.21.0
 */
export function createJwtVerifier(opts: JwtVerifierOptions): {
  verify(token: string): Promise<JwtVerified>;
} {
  if (!opts || typeof opts !== "object") {
    throw new JwtError("invalid_options", "jwt(): verifier options object is required.");
  }
  assertAudienceConfigured(opts, isProductionEnv(opts.env), "createJwtVerifier()");
  if (!Array.isArray(opts.algorithms) || opts.algorithms.length === 0) {
    throw new JwtError(
      "missing_algorithms",
      "jwt(): verifier requires an explicit, non-empty algorithms allowlist — no implicit defaults."
    );
  }
  const allow = new Set<JwtAlgorithm>();
  for (const alg of opts.algorithms) {
    if ((alg as unknown) === "none") {
      throw new JwtError(
        "alg_none_refused",
        'jwt(): alg "none" cannot appear in the algorithms allowlist — it disables signature ' +
          "verification and would let any caller forge a token. Remove it and list only real " +
          "algorithms such as HS256, RS256, or ES256. " +
          "See https://daloyjs.dev/docs/security/secure-defaults-enforcement."
      );
    }
    if (!ALL_ALGS.has(alg)) {
      throw new JwtError("invalid_alg", `jwt(): unknown algorithm "${String(alg)}" in allowlist.`);
    }
    allow.add(alg);
  }
  const hasSym = [...allow].some((a) => SYMMETRIC.has(a));
  if (hasSym && opts.key instanceof Uint8Array && opts.key.byteLength < MIN_HS_KEY_BYTES) {
    throw new JwtError(
      "weak_hs_secret",
      `jwt(): HS* secret must be at least ${MIN_HS_KEY_BYTES} bytes (RFC 7518 §3.2); got ${opts.key.byteLength}.`
    );
  }
  if (hasSym && opts.key instanceof Uint8Array) {
    assertStrongHsKey(opts.key, isProductionEnv(opts.env), "createJwtVerifier()");
  }
  if (hasSym && opts.refuseSymmetricWithJwk !== false && looksLikeJwkSource(opts.key)) {
    throw new JwtError(
      "sym_with_jwk_refused",
      "jwt(): symmetric algorithms (HS*) mixed with a JWK / JWKS key source are refused — this is the documented JWKS confused-deputy attack. Use asymmetric algorithms (RS/PS/ES/EdDSA), or pass refuseSymmetricWithJwk: false to override (not recommended)."
    );
  }
  if (opts.clockSkewSeconds !== undefined) {
    if (
      typeof opts.clockSkewSeconds !== "number" ||
      !Number.isFinite(opts.clockSkewSeconds) ||
      opts.clockSkewSeconds < 0
    ) {
      throw new JwtError(
        "invalid_clock_skew",
        "jwt(): clockSkewSeconds must be a non-negative finite number."
      );
    }
    // A skew this large keeps expired tokens valid long after `exp`; clocks
    // that drift by more than a few minutes need fixing, not tolerance.
    if (opts.clockSkewSeconds > MAX_CLOCK_SKEW_SECONDS) {
      throw new JwtError(
        "invalid_clock_skew",
        `jwt(): clockSkewSeconds must be at most ${MAX_CLOCK_SKEW_SECONDS}; got ${opts.clockSkewSeconds}. ` +
          "A larger skew accepts tokens long after they expire."
      );
    }
  }
  if (opts.isRevoked !== undefined && typeof opts.isRevoked !== "function") {
    throw new JwtError(
      "invalid_is_revoked",
      "jwt(): isRevoked must be a function (verified) => boolean | Promise<boolean>."
    );
  }
  if (
    opts.maxLifetimeSeconds !== undefined &&
    (!Number.isFinite(opts.maxLifetimeSeconds) ||
      opts.maxLifetimeSeconds <= 0 ||
      !Number.isInteger(opts.maxLifetimeSeconds))
  ) {
    throw new JwtError(
      "invalid_max_lifetime",
      "jwt(): verifier maxLifetimeSeconds must be a positive integer."
    );
  }
  const issuers = normalizeStringSet(opts.issuer);
  const audiences = normalizeStringSet(opts.audience);

  const keyCache = new Map<string, CryptoKey>();
  /** LRU of imported resolver JWKs; see {@link jwkMaterialCacheId}. */
  const jwkMaterialCache = new Map<string, CryptoKey>();
  async function resolveKey(header: Record<string, unknown>): Promise<CryptoKey> {
    const algRaw = header.alg;
    if (typeof algRaw !== "string" || !allow.has(algRaw as JwtAlgorithm)) {
      throw new JwtError(
        "alg_not_allowed",
        `jwt(): token alg "${String(algRaw)}" is not in the allowlist.`
      );
    }
    const alg = algRaw as JwtAlgorithm;
    const material = typeof opts.key === "function" ? await opts.key(header) : opts.key;
    if (typeof opts.key !== "function") {
      const cacheKey = alg;
      const cached = keyCache.get(cacheKey);
      if (cached) return cached;
      const imported = await importKey(alg, material, "verify");
      keyCache.set(cacheKey, imported);
      return imported;
    }
    // Resolver-supplied JWKs are cached by alg + their full canonical
    // content, never by kid alone: a hit requires THIS call's resolver to have
    // returned identical key material, so a same-kid rotation re-imports and
    // one caller's lookup can never be answered with another caller's key.
    const cacheId = isJsonWebKey(material) ? jwkMaterialCacheId(alg, material) : undefined;
    if (cacheId === undefined) return importKey(alg, material, "verify");
    const cached = jwkMaterialCache.get(cacheId);
    if (cached) {
      jwkMaterialCache.delete(cacheId);
      jwkMaterialCache.set(cacheId, cached);
      return cached;
    }
    const imported = await importKey(alg, material, "verify");
    jwkMaterialCache.set(cacheId, imported);
    if (jwkMaterialCache.size > MAX_JWK_MATERIAL_CACHE_ENTRIES) {
      jwkMaterialCache.delete(jwkMaterialCache.keys().next().value as string);
    }
    return imported;
  }

  const resolved: ResolvedVerifier = {
    algorithms: allow,
    resolveKey,
    issuers,
    audiences,
    clockSkewSeconds: opts.clockSkewSeconds ?? 0,
    isRevoked: opts.isRevoked ?? null,
    maxLifetimeSeconds: opts.maxLifetimeSeconds ?? null,
    now: resolveClock(opts.now, "createJwtVerifier()"),
  };

  return {
    async verify(token: string): Promise<JwtVerified> {
      return verifyInternal(token, resolved);
    },
  };
}

async function verifyInternal(token: string, r: ResolvedVerifier): Promise<JwtVerified> {
  if (typeof token !== "string" || token.length === 0) {
    throw new JwtError("invalid_token", "jwt(): token must be a non-empty string.");
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new JwtError("invalid_token", "jwt(): token must have three dot-separated segments.");
  }
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    const headerText = DEC.decode(b64urlDecode(headerB64));
    assertShallowJwtJson(headerText, "header");
    header = JSON.parse(headerText, jwtJsonReviver) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof JwtError) throw err;
    throw new JwtError("invalid_token", "jwt(): header is not valid JSON.");
  }
  try {
    const payloadText = DEC.decode(b64urlDecode(payloadB64));
    assertShallowJwtJson(payloadText, "payload");
    payload = JSON.parse(payloadText, jwtJsonReviver) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof JwtError) throw err;
    throw new JwtError("invalid_token", "jwt(): payload is not valid JSON.");
  }
  if (!isJsonObject(header) || !isJsonObject(payload)) {
    throw new JwtError("invalid_token", "jwt(): header and payload must be JSON objects.");
  }
  const algRaw = header.alg;
  if (algRaw === "none") {
    throw new JwtError("alg_none_refused", 'jwt(): token alg "none" is refused.');
  }
  if (typeof algRaw !== "string" || !r.algorithms.has(algRaw as JwtAlgorithm)) {
    throw new JwtError(
      "alg_not_allowed",
      `jwt(): token alg "${String(algRaw)}" is not in the allowlist.`
    );
  }
  const alg = algRaw as JwtAlgorithm;
  // RFC 7515 §4.1.11: a JWS whose header carries `crit` MUST be rejected when
  // any listed extension is not understood. This verifier supports no JWS
  // extensions at all, so any `crit` header is refused outright — otherwise a
  // token smuggling an extension-marked-critical parameter (e.g.
  // `crit:["exp"]` with `exp` mirrored into the header) would be accepted
  // while its critical semantics were silently ignored.
  if (header.crit !== undefined) {
    throw new JwtError(
      "unsupported_crit",
      "jwt(): token header carries 'crit' but this verifier supports no JWS extensions; refusing per RFC 7515 §4.1.11."
    );
  }
  const key = await r.resolveKey(header);
  const sig = b64urlDecode(sigB64);
  const signingInput = ENC.encode(`${headerB64}.${payloadB64}`);
  let ok: boolean;
  try {
    ok = await getCrypto().subtle.verify(
      buildSignAlgorithm(alg),
      key,
      sig as BufferSource,
      signingInput as BufferSource
    );
  } catch {
    throw new JwtError("invalid_signature", "jwt(): signature verification threw.");
  }
  if (!ok) {
    throw new JwtError("invalid_signature", "jwt(): signature verification failed.");
  }

  const now = r.now();
  try {
    assertTemporalClaims(payload as { exp?: unknown; nbf?: unknown; iat?: unknown }, {
      now,
      clockSkewSeconds: r.clockSkewSeconds,
    });
  } catch (err) {
    if (err instanceof TemporalClaimError) {
      throw new JwtError(err.code, `jwt(): ${err.message}`);
    }
    throw err;
  }
  if (r.maxLifetimeSeconds !== null) {
    const exp = payload.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      throw new JwtError(
        "missing_exp",
        "jwt(): verifier maxLifetimeSeconds is set but the token has no exp claim."
      );
    }
    const iat = typeof payload.iat === "number" && Number.isFinite(payload.iat) ? payload.iat : now;
    if (exp - iat > r.maxLifetimeSeconds) {
      throw new JwtError(
        "lifetime_exceeded",
        `jwt(): token lifetime ${exp - iat}s exceeds verifier maxLifetimeSeconds ${r.maxLifetimeSeconds}s.`
      );
    }
  }
  if (r.issuers) {
    const iss = payload.iss;
    if (typeof iss !== "string" || !r.issuers.has(iss)) {
      throw new JwtError(
        "invalid_issuer",
        "jwt(): payload.iss does not match the expected issuer(s)."
      );
    }
  }
  if (r.audiences) {
    const aud = payload.aud;
    if (typeof aud === "string") {
      if (!r.audiences.has(aud)) {
        throw new JwtError(
          "invalid_audience",
          "jwt(): payload.aud does not match the expected audience(s)."
        );
      }
    } else if (Array.isArray(aud)) {
      const matched = aud.some((a) => typeof a === "string" && r.audiences!.has(a));
      if (!matched) {
        throw new JwtError(
          "invalid_audience",
          "jwt(): payload.aud does not match the expected audience(s)."
        );
      }
    } else {
      throw new JwtError(
        "invalid_audience",
        "jwt(): payload.aud is missing or not a string / string[]."
      );
    }
  }
  if (r.isRevoked) {
    const verified: JwtVerified = { header, payload };
    let revoked: boolean;
    try {
      revoked = await r.isRevoked(verified);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new JwtError("revocation_check_failed", `jwt(): isRevoked threw: ${detail}`);
    }
    if (revoked === true) {
      throw new JwtError("token_revoked", "jwt(): token has been revoked.");
    }
  }
  return { header, payload };
}
