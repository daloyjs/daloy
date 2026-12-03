/**
 * First-party `jwk()` Bearer-token middleware that refuses
 * symmetric algorithms outright and verifies tokens against a JWKS source
 * (static object or `https://` URL).
 *
 * Security defaults that cannot be silenced:
 *
 * - Asymmetric-only allowlist (`RS*` / `PS*` / `ES*` / `EdDSA`, plus the
 *   post-quantum `ML-DSA-44` / `ML-DSA-65` / `ML-DSA-87` when listed).
 *   Symmetric `HS*` algorithms are refused at construction — JWK / JWKS keys
 *   are public, and accepting `HS256` signed with the RSA public key is the
 *   classic JWKS confused-deputy attack.
 * - `kid` header REQUIRED on every token. Matching JWK is selected from the
 *   JWKS by `kid`. A token without `kid`, or with a `kid` not present in
 *   the JWKS, is rejected with `401`.
 * - JWT-header `alg` MUST be in the allowlist. When the JWK declares its own
 *   `alg`, the two MUST agree (RFC 7517 §4.4 cross-check). An ML-DSA key is
 *   an RFC 9964 "AKP" JWK, on which `alg` is mandatory and must match.
 * - `exp` / `nbf` / `iat` validated on every verify.
 * - JWKS URLs MUST be `https://` (refused at construction otherwise).
 *   Redirects are refused so the HTTPS/key-authority boundary is not bypassed.
 * - Optional `verify(payload, ctx)` revalidation hook for
 *   revocation lists, token-version counters, etc.
 *
 * The middleware extracts the Bearer token, runs verification, stamps the
 * decoded payload on `ctx.state.user` (with the standard `sub` / `scope`
 * surface that `requireScopes()` already understands), and rejects with
 * RFC-6750-compliant `WWW-Authenticate: Bearer error="invalid_token"` on
 * failure.
 *
 * @since 0.22.0
 */
import { ForbiddenError } from "./errors.js";
import { readResponseBodyUpTo } from "./internal-body.js";
import {
  assertAudienceConfigured,
  createJwtVerifier,
  JwtError,
  type AkpJsonWebKey,
  type JwtAlgorithm,
  type JwtKeyMaterial,
  type JwtVerified,
} from "./jwt.js";
import { parseBearerToken } from "./security.js";
import type { Hooks, PreBodyContext } from "./types.js";
import { markAuthPassed, stampAuthHook } from "./internal-auth.js";

/**
 * Asymmetric algorithms accepted by {@link jwk}. Includes the post-quantum
 * `ML-DSA-44` / `ML-DSA-65` / `ML-DSA-87` (since 1.25.0), which need a
 * runtime whose WebCrypto implements ML-DSA.
 */
export type JwkAlgorithm = Exclude<JwtAlgorithm, "HS256" | "HS384" | "HS512">;

const ALLOWED_JWK_ALGS: ReadonlySet<JwkAlgorithm> = new Set([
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

/** Minimal JWKS document shape (RFC 7517 §5). */
export interface JwkSet {
  /**
   * Public JWKs; each entry should carry a `kid` so tokens can select their key.
   * Typed as the Web Crypto `JsonWebKey` plus `kid` (since 1.12.0), so a key
   * exported with `crypto.subtle.exportKey("jwk", ...)` can be tagged inline.
   * ML-DSA keys use the RFC 9964 {@link AkpJsonWebKey} shape (since 1.25.0).
   */
  keys: Array<(JsonWebKey | AkpJsonWebKey) & { kid?: string }>;
}

/**
 * Source for the verifier's public keys. Either an in-memory JWKS, a
 * `https://` URL (fetched directly with TTL caching; redirects are refused),
 * or a custom async resolver.
 */
export type JwkSource = JwkSet | string | (() => JwkSet | Promise<JwkSet>);

/**
 * Per-request payload-revalidation hook run before request-body I/O.
 * The supplied {@link PreBodyContext} exposes raw headers/query/params and an
 * always-`undefined` body.
 */
export type JwkVerifyHook = (
  payload: Record<string, unknown>,
  ctx: PreBodyContext<any>
) => boolean | void | Promise<boolean | void>;

/**
 * Options for {@link jwk}: the JWKS source and asymmetric algorithm allowlist
 * are required; issuer / audience / clock-skew checks, JWKS fetch caching,
 * and a per-request revalidation hook are opt-in.
 */
export interface JwkOptions {
  /** JWKS source (object, URL, or resolver). */
  jwks: JwkSource;
  /**
   * Explicit asymmetric algorithm allowlist. Required and non-empty.
   * Symmetric `HS*` algorithms are refused at construction time. List an
   * `ML-DSA-*` algorithm to accept post-quantum tokens from an issuer that
   * publishes ML-DSA keys; nothing accepts them by default.
   */
  algorithms: JwkAlgorithm[];
  /** Optional expected issuer (string or allowlist). */
  issuer?: string | string[];
  /**
   * Expected audience (string or allowlist). Required in production unless
   * {@link JwkOptions.allowAnyAudience} is set; an App resolving to production
   * refuses to register `jwk()` without one.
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
   * Maximum accepted token lifetime in seconds. When set, requires `exp` and
   * enforces `exp - (iat ?? now) <= maxLifetimeSeconds` through the JWT verifier.
   * Must be a positive integer. Omit to preserve uncapped verification,
   * which validates `exp` when present but does not require it.
   */
  maxLifetimeSeconds?: number;
  /** Clock skew tolerance applied to `exp` / `nbf` / `iat`. Default `0`. */
  clockSkewSeconds?: number;
  /**
   * Optional injectable clock returning **Unix seconds**, forwarded to the
   * underlying JWT verifier (see {@link JwtVerifierOptions.now}). Lets a test
   * suite that pins time verify tokens it minted under the same pinned clock
   * instead of mixing wall-clock tokens with a frozen app clock. The JWKS
   * fetch cache keeps using the wall clock. Must be a function; the wall
   * clock is used when omitted.
   *
   * @since 1.18.0
   */
  now?: () => number;
  /** `WWW-Authenticate` realm. Default: `"api"`. */
  realm?: string;
  /**
   * TTL for fetched JWKS responses (seconds). Default `300` (5m). Ignored
   * when `jwks` is not a URL.
   */
  fetchTtlSeconds?: number;
  /**
   * Grace window (seconds) during which a *previously fetched* JWKS keeps
   * being served if a TTL-expiry refresh fails (network error, non-2xx,
   * or malformed body). Measured from the last successful fetch, on top of
   * {@link fetchTtlSeconds}; a transient IdP blip therefore does not fail
   * every request while a perfectly valid cached key set is in hand. The
   * first fetch is never eligible (there is no last-good set to fall back
   * to), so an unreachable IdP at boot still rejects. Tokens are always
   * cryptographically verified and `exp`-checked regardless. Set to `0` to
   * disable and fail closed the moment the TTL lapses. Default `3600` (1h).
   * After a failed refresh the stale set is served without refetching for a
   * cooldown of `min(fetchTtlSeconds, 10)` seconds, so an IdP outage does not
   * trigger an outbound fetch per request. Ignored when `jwks` is not a URL.
   *
   * @since 0.41.0
   */
  maxStaleSeconds?: number;
  /**
   * Optional `fetch` implementation override (mainly for tests). Defaults
    * to global `fetch`. Overrides must honor `redirect: "error"` to preserve
    * the configured HTTPS signing-key authority.
   */
  fetch?: typeof fetch;
  /**
   * Optional per-request revalidation hook. Returning `false` rejects the
   * request with `403`; returning `true` or `undefined` accepts. Use for
   * revocation lists / token-version counters / "user changed password since
   * this JWT was issued". Runs before request-body I/O. Since 1.20.0 it runs
   * before `ctx.state.user` is stamped (read the claims from its `payload`
   * argument), so a revoked token never sets `ctx.state.user`.
   *
   * @since 0.22.0
   */
  verify?: JwkVerifyHook;
}

interface JwksCacheEntry {
  jwks: JwkSet;
  fetchedAt: number;
}

function unauthorized(realm: string, errorCode?: string, description?: string): Response {
  const parts = [`Bearer realm="${realm}"`];
  if (errorCode) parts.push(`error="${errorCode}"`);
  if (description) parts.push(`error_description="${sanitizeAuthParam(description)}"`);
  return new Response(
    JSON.stringify({
      type: "https://daloyjs.dev/errors/unauthorized",
      title: "Unauthorized",
      status: 401,
      detail: description,
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/problem+json",
        "www-authenticate": parts.join(", "),
        "cache-control": "no-store",
      },
    }
  );
}

function sanitizeAuthParam(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f"\\]/g, "");
}

function isJwkSet(value: unknown): value is JwkSet {
  return (
    typeof value === "object" && value !== null && Array.isArray((value as { keys?: unknown }).keys)
  );
}

function findJwkByKid(jwks: JwkSet, kid: string): JsonWebKey | undefined {
  for (const k of jwks.keys) {
    if (typeof k === "object" && k !== null && (k as { kid?: unknown }).kid === kid) {
      return k;
    }
  }
  return undefined;
}

const MAX_JWKS_BYTES = 1_048_576;
const JWKS_TEXT_DECODER = new TextDecoder();

function makeJwksLoader(
  source: JwkSource,
  fetchImpl: typeof fetch,
  ttlSeconds: number,
  maxStaleSeconds: number
): () => Promise<JwkSet> {
  if (typeof source === "string") {
    if (!source.startsWith("https://")) {
      throw new Error("jwk(): jwks URL must be https:// — refusing plaintext JWKS source.");
    }
    let cache: JwksCacheEntry | undefined;
    let lastFailedRefreshAt = 0;
    const retryCooldownMs = Math.min(ttlSeconds * 1000, 10_000);
    let inflight: Promise<JwkSet> | undefined;
    return () => {
      const now = Date.now();
      if (cache && now - cache.fetchedAt < ttlSeconds * 1000) {
        return Promise.resolve(cache.jwks);
      }
      if (
        cache &&
        maxStaleSeconds > 0 &&
        retryCooldownMs > 0 &&
        lastFailedRefreshAt > 0 &&
        now - lastFailedRefreshAt < retryCooldownMs &&
        now - cache.fetchedAt < (ttlSeconds + maxStaleSeconds) * 1000
      ) {
        return Promise.resolve(cache.jwks);
      }
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const res = await fetchImpl(source, {
            headers: { accept: "application/json" },
            redirect: "error",
          });
          if (!res.ok) {
            throw new Error(`jwk(): JWKS fetch failed with status ${res.status}.`);
          }
          let body: unknown;
          if (res instanceof Response && res.body !== null) {
            const bytes = await readResponseBodyUpTo(res, MAX_JWKS_BYTES);
            if (bytes === null) {
              throw new Error(`jwk(): JWKS response exceeded maximum size (${MAX_JWKS_BYTES} bytes).`);
            }
            body = JSON.parse(JWKS_TEXT_DECODER.decode(bytes));
          } else {
            body = await (res as Response).json();
          }
          if (!isJwkSet(body)) {
            throw new Error("jwk(): JWKS response is not a valid JWK Set (missing keys[]).");
          }
          lastFailedRefreshAt = 0;
          cache = { jwks: body, fetchedAt: Date.now() };
          return body;
        } catch (err) {
          // Stale-while-error: a TTL-expiry refresh that fails must not take
          // down all auth when a last-good JWKS is still within the grace
          // window. Public verification keys rotate slowly; tokens remain
          // cryptographically verified and exp-checked either way. The first
          // fetch (no cache) always rethrows, so an unreachable IdP at boot
          // still fails closed.
          if (
            cache &&
            maxStaleSeconds > 0 &&
            Date.now() - cache.fetchedAt < (ttlSeconds + maxStaleSeconds) * 1000
          ) {
            lastFailedRefreshAt = Date.now();
            return cache.jwks;
          }
          throw err;
        } finally {
          inflight = undefined;
        }
      })();
      return inflight;
    };
  }
  if (typeof source === "function") {
    return async () => {
      const result = await source();
      if (!isJwkSet(result)) {
        throw new Error("jwk(): resolver returned a value that is not a valid JWK Set.");
      }
      return result;
    };
  }
  if (!isJwkSet(source)) {
    throw new Error(
      "jwk(): jwks option must be a JWK Set, an https:// URL, or a resolver function."
    );
  }
  return () => Promise.resolve(source);
}

/**
 * Bearer-token JWT middleware backed by a JWKS source. Refuses symmetric
 * algorithms at construction time, requires every token to carry a `kid`
 * header, matches that `kid` against the JWKS, and cross-checks the JWT
 * header `alg` against the JWK's own `alg` (when present).
 * URL sources are fetched with redirects disabled; redirecting refreshes
 * follow the existing last-good-key grace policy, never installing new keys.
 * The JWKS is loaded per verification, after the token header parses, and
 * each key is WebCrypto-imported once for the life of the middleware (cached
 * by its full content, so same-`kid` rotations take effect immediately).
 * Set `maxLifetimeSeconds` to require expiry and cap accepted token lifetimes.
 * ML-DSA tokens verify when their algorithm is listed and the JWKS carries a
 * matching RFC 9964 "AKP" key; on a runtime without ML-DSA they are a `401`.
 * A Bearer token containing whitespace or a comma (including comma-joined
 * duplicate `Authorization` headers) is a `401` before verification.
 *
 * @example
 * ```ts
 * import { App, jwk, requireScopes } from "@daloyjs/core";
 *
 * app.use(jwk({
 *   jwks: "https://login.example.com/.well-known/jwks.json",
 *   algorithms: ["RS256", "ES256"],
 *   issuer: "https://login.example.com/",
 *   audience: "books-api",
 * }));
 *
 * app.post(
 *   "/items",
 *   { hooks: requireScopes(["items:write"]), responses: { 200: { description: "ok" } } },
 *   () => ({ status: 200 as const, body: { ok: true } }),
 * );
 * ```
 *
 * @param opts - JWKS source, algorithm allowlist, and claim checks; see
 *   {@link JwkOptions}.
 * @returns A {@link Hooks} object to pass to `app.use()` or a route's `hooks`;
 *   failed auth yields a `401` problem+json with `WWW-Authenticate`.
 * @throws {Error} at construction for missing options, an empty or
 *   symmetric-containing allowlist, invalid TTLs or lifetime cap, or a malformed realm.
 * @throws {JwtError} (`invalid_options`) when there is no `audience` and
 *   `allowAnyAudience` is not set, in production: at construction when
 *   `NODE_ENV=production`, and when registered on an App that resolves to
 *   production; also at construction when `now` is set but is not a function.
 * @since 0.22.0
 */
export function jwk(opts: JwkOptions): Hooks {
  if (!opts || typeof opts !== "object") {
    throw new Error("jwk(): options object is required.");
  }
  if (!Array.isArray(opts.algorithms) || opts.algorithms.length === 0) {
    throw new Error("jwk(): algorithms is a required, non-empty asymmetric-only allowlist.");
  }
  for (const alg of opts.algorithms) {
    if (!ALLOWED_JWK_ALGS.has(alg)) {
      throw new Error(
        `jwk(): algorithm "${String(alg)}" is not asymmetric — symmetric (HS*) algorithms are refused by jwk() to close the JWKS confused-deputy attack.`
      );
    }
  }
  if (opts.maxLifetimeSeconds !== undefined) {
    if (
      typeof opts.maxLifetimeSeconds !== "number" ||
      !Number.isFinite(opts.maxLifetimeSeconds) ||
      !Number.isInteger(opts.maxLifetimeSeconds) ||
      opts.maxLifetimeSeconds <= 0
    ) {
      throw new Error("jwk(): maxLifetimeSeconds must be a positive integer.");
    }
  }
  if (opts.fetchTtlSeconds !== undefined) {
    if (
      typeof opts.fetchTtlSeconds !== "number" ||
      !Number.isFinite(opts.fetchTtlSeconds) ||
      opts.fetchTtlSeconds < 0
    ) {
      throw new Error("jwk(): fetchTtlSeconds must be a non-negative finite number.");
    }
  }
  if (opts.maxStaleSeconds !== undefined) {
    if (
      typeof opts.maxStaleSeconds !== "number" ||
      !Number.isFinite(opts.maxStaleSeconds) ||
      opts.maxStaleSeconds < 0
    ) {
      throw new Error("jwk(): maxStaleSeconds must be a non-negative finite number.");
    }
  }
  const realm = opts.realm ?? "api";
  if (/["\r\n\0]/.test(realm)) {
    throw new Error("jwk(): realm must not contain quotes, CR, LF, or NUL bytes.");
  }
  const ttl = opts.fetchTtlSeconds ?? 300;
  const maxStale = opts.maxStaleSeconds ?? 3600;
  const loader = makeJwksLoader(
    opts.jwks,
    opts.fetch ?? (globalThis.fetch as typeof fetch),
    ttl,
    maxStale
  );

  const algorithms = [...opts.algorithms] as JwtAlgorithm[];

  // One verifier per jwk() instance, so its import cache (keyed by alg + full
  // JWK content, see createJwtVerifier) survives across requests: each key is
  // imported once, not on every request. The JWKS is loaded INSIDE the key
  // resolver, so every verification selects its key from the set that its own
  // loader call returned. There is deliberately no shared "current JWKS"
  // state: that would let a concurrent request's key set answer this token.
  const verifier = createJwtVerifier({
    algorithms,
    issuer: opts.issuer,
    audience: opts.audience,
    ...(opts.allowAnyAudience !== undefined ? { allowAnyAudience: opts.allowAnyAudience } : {}),
    maxLifetimeSeconds: opts.maxLifetimeSeconds,
    clockSkewSeconds: opts.clockSkewSeconds,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    // Resolver picks the JWK by `kid` and enforces the alg cross-check.
    key: async (header: Record<string, unknown>) => {
      const kid = header.kid;
      if (typeof kid !== "string" || kid.length === 0) {
        throw new JwtError("missing_kid", "jwk(): token header is missing kid.");
      }
      const jwks = await loader();
      const jwkMatch = findJwkByKid(jwks, kid);
      if (!jwkMatch) {
        throw new JwtError("kid_not_found", `jwk(): kid "${kid}" is not present in the JWKS.`);
      }
      const headerAlg = header.alg;
      const jwkAlg = (jwkMatch as { alg?: unknown }).alg;
      if (typeof jwkAlg === "string" && jwkAlg !== headerAlg) {
        throw new JwtError(
          "alg_mismatch",
          `jwk(): token alg "${String(headerAlg)}" does not match JWK alg "${jwkAlg}".`
        );
      }
      return jwkMatch as JwtKeyMaterial;
    },
  });

  const authHooks: Hooks = {
    async preBody(ctx) {
      const token = parseBearerToken(ctx.request.headers.get("authorization"));
      if (token === undefined) {
        return unauthorized(realm);
      }
      let verified: JwtVerified;
      try {
        verified = await verifier.verify(token);
      } catch (err) {
        const message = err instanceof JwtError ? err.message : "JWT verification failed";
        return unauthorized(realm, "invalid_token", message);
      }
      // Stamp a user-shaped view on ctx.state so requireScopes() and handlers
      // can read it without re-parsing the JWT.
      // Only once opts.verify() accepted it, so a revoked token never leaves
      // an identity on ctx.state.
      const payload = verified.payload;
      if (opts.verify) {
        const ok = await opts.verify(payload, ctx);
        if (ok === false) throw new ForbiddenError("Token revoked");
      }
      const scopes = extractScopes(payload);
      (ctx.state as Record<string, unknown>).user = {
        sub: payload.sub,
        scopes,
        claims: payload,
      };
      markAuthPassed(ctx);
      return undefined;
    },
  };
  // Same global symbol as middleware's AUTH_HOOK_MARKER (stamped inline to keep
  // the middleware module out of jwk's bundle): lets the route-auth boot guard
  // recognize that a route declaring `auth:` is actually enforced here.
  stampAuthHook(authHooks, true);
  // The App reports its resolved environment when the hooks are registered,
  // which covers `new App({ env: "production" })` without NODE_ENV (the
  // verifier above can only read NODE_ENV).
  (authHooks as Record<PropertyKey, unknown>)[Symbol.for("daloyjs.hooks.appProduction")] = (
    production: boolean,
  ): void => assertAudienceConfigured(opts, production, "jwk()");
  return authHooks;
}

function extractScopes(payload: Record<string, unknown>): readonly string[] {
  // RFC 8693 / OAuth2: `scope` is a space-delimited string; some IdPs emit
  // `scp` (Microsoft Entra ID / Azure AD) or `scopes` (custom). Accept all
  // three for ergonomics while staying strict on shape. Entra issues `scp` as
  // a space-delimited string, other IdPs as an array: accept both.
  const scp =
    typeof payload.scp === "string"
      ? payload.scp
      : Array.isArray(payload.scp)
        ? payload.scp.filter((scope): scope is string => typeof scope === "string").join(" ")
        : "";
  const scopes = Array.isArray(payload.scopes)
    ? payload.scopes.filter((scope): scope is string => typeof scope === "string").join(" ")
    : "";
  const raw = (typeof payload.scope === "string" && payload.scope) || scp || scopes || "";
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(/\s+/)) {
    if (piece.length === 0) continue;
    if (seen.has(piece)) continue;
    seen.add(piece);
    out.push(piece);
  }
  return out;
}
