import { test } from "node:test";
import assert from "node:assert/strict";

import {
  App,
  createJwtSigner,
  createJwtVerifier,
  jwk,
  type AkpJsonWebKey,
  type JwkSet,
  type MlDsaAlgorithm,
} from "../src/index.js";

// ML-DSA (FIPS 204) JWT support per RFC 9964: `ML-DSA-44` / `-65` / `-87`
// with "AKP" JSON Web Keys. Two groups of tests:
//
//   - Round trips and signature checks need a runtime whose WebCrypto
//     implements ML-DSA, and are skipped (with a reason) where it does not.
//   - Key-shape validation and the unsupported-runtime path are decided before
//     or around WebCrypto, so they run on every runtime.

const ALGS: readonly MlDsaAlgorithm[] = ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"];

/** RFC 9964 Table 1, in bytes. */
const SIZES: Record<MlDsaAlgorithm, { pub: number; sig: number }> = {
  "ML-DSA-44": { pub: 1312, sig: 2420 },
  "ML-DSA-65": { pub: 1952, sig: 3309 },
  "ML-DSA-87": { pub: 2592, sig: 4627 },
};

const ML_DSA_AVAILABLE = await crypto.subtle
  .generateKey({ name: "ML-DSA-44" }, true, ["sign", "verify"])
  .then(
    () => true,
    () => false,
  );
const needsMlDsa = ML_DSA_AVAILABLE ? {} : { skip: "this runtime's WebCrypto has no ML-DSA" };

const b64u = (value: Uint8Array | string): string => Buffer.from(value).toString("base64url");
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

async function genPair(alg: MlDsaAlgorithm): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey({ name: alg }, true, ["sign", "verify"])) as CryptoKeyPair;
}

async function publicJwk(pair: CryptoKeyPair, kid?: string): Promise<AkpJsonWebKey> {
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as unknown as AkpJsonWebKey;
  return kid === undefined ? exported : { ...exported, kid };
}

async function privateJwk(pair: CryptoKeyPair): Promise<AkpJsonWebKey> {
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as unknown as AkpJsonWebKey;
}

/** Mint a token with WebCrypto directly, independent of createJwtSigner(). */
async function mintRaw(
  alg: MlDsaAlgorithm,
  key: CryptoKey,
  header: Record<string, unknown> = {},
  claims: Record<string, unknown> = {},
): Promise<string> {
  const input = `${b64u(JSON.stringify({ alg, typ: "JWT", ...header }))}.${b64u(
    JSON.stringify({ sub: "user-1", exp: nowSeconds() + 300, ...claims }),
  )}`;
  const sig = await crypto.subtle.sign({ name: alg }, key, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

/** A structurally valid token whose signature is never reached by the test. */
function unsignedToken(alg: string, header: Record<string, unknown> = {}): string {
  return `${b64u(JSON.stringify({ alg, typ: "JWT", ...header }))}.${b64u(
    JSON.stringify({ sub: "user-1", exp: nowSeconds() + 300 }),
  )}.AAAA`;
}

/** An AKP JWK that passes shape validation without needing real key material. */
function shapedJwk(alg: MlDsaAlgorithm, extra: Record<string, unknown> = {}): AkpJsonWebKey {
  const pubChars = Math.ceil((SIZES[alg].pub * 4) / 3);
  return { kty: "AKP", alg, pub: "A".repeat(pubChars), ...extra } as AkpJsonWebKey;
}

/** Make WebCrypto refuse every ML-DSA JWK import with the given DOMException name. */
async function withMlDsaImportFailing(name: string, fn: () => Promise<void>): Promise<void> {
  const subtle = crypto.subtle as SubtleCrypto & { importKey: SubtleCrypto["importKey"] };
  const original = subtle.importKey;
  subtle.importKey = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto["importKey"]>) {
    const algorithm = args[2] as { name?: string };
    if (typeof algorithm?.name === "string" && algorithm.name.startsWith("ML-DSA")) {
      return Promise.reject(new DOMException("simulated importer failure", name));
    }
    return (original as (...a: unknown[]) => Promise<CryptoKey>).apply(this, args);
  } as SubtleCrypto["importKey"];
  try {
    await fn();
  } finally {
    delete (subtle as unknown as Record<string, unknown>).importKey;
  }
  assert.equal(crypto.subtle.importKey, original, "importKey stub restored");
}

function appWith(jwks: JwkSet, algorithms: Parameters<typeof jwk>[0]["algorithms"]) {
  const app = new App({ logger: false });
  app.use(jwk({ jwks, algorithms }));
  app.route({
    method: "GET",
    path: "/",
    responses: { 200: { description: "ok" } },
    handler: (ctx) => ({
      status: 200 as const,
      body: { sub: (ctx.state as { user?: { sub?: unknown } }).user?.sub },
    }),
  });
  return app;
}

const call = (app: App<any>, token: string) =>
  app.request(new Request("http://api.test/", { headers: { authorization: `Bearer ${token}` } }));

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

for (const alg of ALGS) {
  test(`${alg}: signer and verifier round-trip with CryptoKeys`, needsMlDsa, async () => {
    const pair = await genPair(alg);
    const signer = createJwtSigner({ alg, key: pair.privateKey, maxLifetimeSeconds: 600 });
    const token = await signer.sign({ sub: "user-1", exp: nowSeconds() + 300 });

    const [, , sigB64] = token.split(".") as [string, string, string];
    assert.equal(Buffer.from(sigB64, "base64url").byteLength, SIZES[alg].sig, "raw FIPS 204 signature size");
    assert.ok(token.length < 16 * 1024, "fits under the Node adapter's default 16 KiB header cap");

    const verifier = createJwtVerifier({ algorithms: [alg], key: pair.publicKey });
    const verified = await verifier.verify(token);
    assert.equal(verified.header.alg, alg);
    assert.equal(verified.payload.sub, "user-1");
  });

  test(`${alg}: verifier accepts a WebCrypto-minted token with an AKP public JWK`, needsMlDsa, async () => {
    const pair = await genPair(alg);
    const pub = await publicJwk(pair);
    assert.equal(pub.kty, "AKP");
    assert.equal(Buffer.from(pub.pub, "base64url").byteLength, SIZES[alg].pub);

    const verifier = createJwtVerifier({ algorithms: [alg], key: pub });
    const verified = await verifier.verify(await mintRaw(alg, pair.privateKey));
    assert.equal(verified.payload.sub, "user-1");
  });
}

test("ML-DSA-65: signer accepts an AKP private JWK carrying the 32-byte seed", needsMlDsa, async () => {
  const pair = await genPair("ML-DSA-65");
  const priv = await privateJwk(pair);
  assert.equal(Buffer.from(priv.priv as string, "base64url").byteLength, 32);

  const signer = createJwtSigner({ alg: "ML-DSA-65", key: priv, maxLifetimeSeconds: 600 });
  const token = await signer.sign({ sub: "seeded", exp: nowSeconds() + 60 });
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: await publicJwk(pair) });
  assert.equal((await verifier.verify(token)).payload.sub, "seeded");
});

test("ML-DSA-65: a resolver returning identical AKP JWKs imports the key once", needsMlDsa, async () => {
  const pair = await genPair("ML-DSA-65");
  const pub = await publicJwk(pair, "pq-1");
  const token = await mintRaw("ML-DSA-65", pair.privateKey, { kid: "pq-1" });
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: () => ({ ...pub }) });

  const subtle = crypto.subtle as SubtleCrypto & { importKey: SubtleCrypto["importKey"] };
  const original = subtle.importKey;
  let imports = 0;
  subtle.importKey = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto["importKey"]>) {
    imports++;
    return (original as (...a: unknown[]) => Promise<CryptoKey>).apply(this, args);
  } as SubtleCrypto["importKey"];
  try {
    await verifier.verify(token);
    await verifier.verify(token);
  } finally {
    delete (subtle as unknown as Record<string, unknown>).importKey;
  }
  assert.equal(imports, 1, "the 2.6 KB public key still fits the import cache");
});

test("jwk(): verifies an ML-DSA token next to a classical key in the same JWKS", needsMlDsa, async () => {
  const pq = await genPair("ML-DSA-65");
  const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const ecPub = { ...(await crypto.subtle.exportKey("jwk", ec.publicKey)), kid: "ec-1", alg: "ES256" };
  const jwks: JwkSet = { keys: [ecPub, await publicJwk(pq, "pq-1")] };
  const app = appWith(jwks, ["ES256", "ML-DSA-65"]);

  const pqRes = await call(app, await mintRaw("ML-DSA-65", pq.privateKey, { kid: "pq-1" }));
  assert.equal(pqRes.status, 200);
  assert.deepEqual(await pqRes.json(), { sub: "user-1" });

  const ecSigner = createJwtSigner({
    alg: "ES256",
    key: ec.privateKey,
    maxLifetimeSeconds: 600,
    header: { kid: "ec-1" },
  });
  const ecRes = await call(app, await ecSigner.sign({ sub: "classic", exp: nowSeconds() + 60 }));
  assert.equal(ecRes.status, 200, "classical tokens keep verifying during a migration");
});

// ---------------------------------------------------------------------------
// Unhappy paths: signatures (need ML-DSA)
// ---------------------------------------------------------------------------

test("[unhappy] ML-DSA-65: a flipped signature byte is rejected", needsMlDsa, async () => {
  const pair = await genPair("ML-DSA-65");
  const token = await mintRaw("ML-DSA-65", pair.privateKey);
  const [h, p, s] = token.split(".") as [string, string, string];
  const sig = Buffer.from(s, "base64url");
  sig[100] = sig[100]! ^ 0x01;
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: pair.publicKey });
  await assert.rejects(verifier.verify(`${h}.${p}.${b64u(sig)}`), { code: "invalid_signature" });
});

test("[unhappy] ML-DSA-65: an altered payload is rejected", needsMlDsa, async () => {
  const pair = await genPair("ML-DSA-65");
  const token = await mintRaw("ML-DSA-65", pair.privateKey);
  const [h, , s] = token.split(".") as [string, string, string];
  const forged = b64u(JSON.stringify({ sub: "admin", exp: nowSeconds() + 300 }));
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: pair.publicKey });
  await assert.rejects(verifier.verify(`${h}.${forged}.${s}`), { code: "invalid_signature" });
});

test("[unhappy] ML-DSA-65: truncated and empty signatures are rejected", needsMlDsa, async () => {
  const pair = await genPair("ML-DSA-65");
  const token = await mintRaw("ML-DSA-65", pair.privateKey);
  const [h, p, s] = token.split(".") as [string, string, string];
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: pair.publicKey });
  await assert.rejects(verifier.verify(`${h}.${p}.${s.slice(0, 400)}`), { code: "invalid_signature" });
  await assert.rejects(verifier.verify(`${h}.${p}.`), { code: "invalid_signature" });
});

test("[unhappy] ML-DSA: another key of the same parameter set does not verify", needsMlDsa, async () => {
  const signerPair = await genPair("ML-DSA-44");
  const otherPair = await genPair("ML-DSA-44");
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-44"], key: await publicJwk(otherPair) });
  await assert.rejects(verifier.verify(await mintRaw("ML-DSA-44", signerPair.privateKey)), {
    code: "invalid_signature",
  });
});

test("[unhappy] ML-DSA: a CryptoKey for one parameter set is refused for another", needsMlDsa, async () => {
  const pair44 = await genPair("ML-DSA-44");
  const pair65 = await genPair("ML-DSA-65");
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-44", "ML-DSA-65"], key: pair44.publicKey });
  await assert.rejects(verifier.verify(await mintRaw("ML-DSA-65", pair65.privateKey)), {
    code: "key_algorithm_mismatch",
  });
  const signer = createJwtSigner({ alg: "ML-DSA-65", key: pair44.privateKey, maxLifetimeSeconds: 60 });
  await assert.rejects(signer.sign({ exp: nowSeconds() + 30 }), { code: "key_algorithm_mismatch" });
});

test("[unhappy] ML-DSA: a public key relabelled as a larger parameter set is refused", needsMlDsa, async () => {
  const pair44 = await genPair("ML-DSA-44");
  const relabelled = { ...(await publicJwk(pair44)), alg: "ML-DSA-65" } as AkpJsonWebKey;
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: relabelled });
  await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), { code: "invalid_key" });
});

// ---------------------------------------------------------------------------
// Unhappy paths: allowlist and key shape (run on every runtime)
// ---------------------------------------------------------------------------

test("[unhappy] ML-DSA is never accepted unless the allowlist names it", async () => {
  const classical = createJwtVerifier({ algorithms: ["ES256", "RS256", "EdDSA"], key: shapedJwk("ML-DSA-65") });
  for (const alg of ALGS) {
    await assert.rejects(classical.verify(unsignedToken(alg)), { code: "alg_not_allowed" });
  }
  const onlyOneSet = createJwtVerifier({ algorithms: ["ML-DSA-44"], key: shapedJwk("ML-DSA-44") });
  await assert.rejects(onlyOneSet.verify(unsignedToken("ML-DSA-87")), { code: "alg_not_allowed" });
});

test("[unhappy] an ML-DSA-only verifier refuses classical and unsigned tokens", async () => {
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: shapedJwk("ML-DSA-65") });
  await assert.rejects(verifier.verify(unsignedToken("ES256")), { code: "alg_not_allowed" });
  await assert.rejects(verifier.verify(unsignedToken("HS256")), { code: "alg_not_allowed" });
  await assert.rejects(verifier.verify(unsignedToken("none")), { code: "alg_none_refused" });
  await assert.rejects(verifier.verify(unsignedToken("ml-dsa-65")), { code: "alg_not_allowed" });
});

test("[unhappy] unknown ML-DSA-looking names are refused at construction", () => {
  for (const alg of ["ML-DSA-128", "ML-DSA", "HashML-DSA-65", "SLH-DSA-SHA2-128s"]) {
    assert.throws(
      () => createJwtVerifier({ algorithms: [alg as MlDsaAlgorithm], key: shapedJwk("ML-DSA-65") }),
      { code: "invalid_alg" },
    );
    assert.throws(
      () => createJwtSigner({ alg: alg as MlDsaAlgorithm, key: shapedJwk("ML-DSA-65"), maxLifetimeSeconds: 60 }),
      { code: "invalid_alg" },
    );
  }
});

test("[unhappy] HS* mixed with an AKP JWK source is still refused at construction", () => {
  assert.throws(
    () => createJwtVerifier({ algorithms: ["HS256", "ML-DSA-65"], key: shapedJwk("ML-DSA-65") }),
    { code: "sym_with_jwk_refused" },
  );
});

test("[unhappy] ML-DSA refuses a JWK that is not kty AKP", async () => {
  const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const candidates: JsonWebKey[] = [
    await crypto.subtle.exportKey("jwk", ec.publicKey),
    { kty: "RSA", n: "AQAB", e: "AQAB" },
    { kty: "OKP", crv: "Ed25519", x: "A".repeat(43) },
    { ...shapedJwk("ML-DSA-65"), kty: "akp" } as unknown as JsonWebKey,
  ];
  for (const key of candidates) {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), { code: "invalid_key" });
  }
});

test("[unhappy] ML-DSA requires the AKP JWK's alg to equal the token algorithm", async () => {
  const missing = shapedJwk("ML-DSA-65");
  delete (missing as Partial<AkpJsonWebKey>).alg;
  const cases: AkpJsonWebKey[] = [
    missing,
    shapedJwk("ML-DSA-65", { alg: "ML-DSA-44" }),
    shapedJwk("ML-DSA-65", { alg: "ES256" }),
    shapedJwk("ML-DSA-65", { alg: 65 }),
  ];
  for (const key of cases) {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), { code: "key_algorithm_mismatch" });
  }
});

test("[unhappy] ML-DSA refuses a pub that is missing, mis-sized, or not base64url", async () => {
  const good = shapedJwk("ML-DSA-65").pub;
  const badPubs: unknown[] = [
    undefined,
    "",
    good.slice(1),
    `${good}A`,
    shapedJwk("ML-DSA-44").pub,
    shapedJwk("ML-DSA-87").pub,
    `${good.slice(1)}+`,
    `${good.slice(1)}=`,
    [good],
  ];
  for (const pub of badPubs) {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: shapedJwk("ML-DSA-65", { pub }) });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), { code: "invalid_key" });
  }
});

test("[unhappy] ML-DSA refuses a verification key that carries priv", async () => {
  const leaked = shapedJwk("ML-DSA-65", { priv: "A".repeat(43) });
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: leaked });
  await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), {
    code: "invalid_key",
    message: /must not carry priv/,
  });
});

test("[unhappy] ML-DSA signer refuses a JWK without a 32-byte seed", async () => {
  for (const priv of [undefined, "", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}+`, 7]) {
    const signer = createJwtSigner({
      alg: "ML-DSA-65",
      key: shapedJwk("ML-DSA-65", { priv }),
      maxLifetimeSeconds: 60,
    });
    await assert.rejects(signer.sign({ exp: nowSeconds() + 30 }), { code: "invalid_key" });
  }
});

test("[unhappy] ML-DSA refuses raw byte keys", async () => {
  const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: new Uint8Array(1952) });
  await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), { code: "invalid_key" });
});

test("[unhappy] key errors never echo JWK contents", async () => {
  const marker = "SECRET_MARKER_VALUE";
  const cases: AkpJsonWebKey[] = [
    shapedJwk("ML-DSA-65", { kty: marker }),
    shapedJwk("ML-DSA-65", { alg: marker }),
    shapedJwk("ML-DSA-65", { pub: marker }),
    shapedJwk("ML-DSA-65", { priv: marker }),
  ];
  for (const key of cases) {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), (err: Error) => {
      assert.ok(!err.message.includes(marker), err.message);
      return true;
    });
  }
});

// ---------------------------------------------------------------------------
// Unhappy paths: runtime without ML-DSA (simulated, run on every runtime)
// ---------------------------------------------------------------------------

test("[unhappy] a runtime without ML-DSA yields unsupported_alg, not a raw DOMException", async () => {
  await withMlDsaImportFailing("NotSupportedError", async () => {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: shapedJwk("ML-DSA-65") });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), {
      name: "JwtError",
      code: "unsupported_alg",
    });
    const signer = createJwtSigner({
      alg: "ML-DSA-65",
      key: shapedJwk("ML-DSA-65", { priv: "A".repeat(43) }),
      maxLifetimeSeconds: 60,
    });
    await assert.rejects(signer.sign({ exp: nowSeconds() + 30 }), { code: "unsupported_alg" });
  });
});

test("[unhappy] any other importer refusal of an ML-DSA JWK is invalid_key", async () => {
  await withMlDsaImportFailing("DataError", async () => {
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: shapedJwk("ML-DSA-65") });
    await assert.rejects(verifier.verify(unsignedToken("ML-DSA-65")), {
      name: "JwtError",
      code: "invalid_key",
    });
  });
});

test("[unhappy] jwk(): an ML-DSA token on a runtime without ML-DSA is a 401, never a 500", async () => {
  await withMlDsaImportFailing("NotSupportedError", async () => {
    const app = appWith({ keys: [{ ...shapedJwk("ML-DSA-65"), kid: "pq-1" }] }, ["ML-DSA-65"]);
    const res = await call(app, unsignedToken("ML-DSA-65", { kid: "pq-1" }));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /error="invalid_token"/);
  });
});

// ---------------------------------------------------------------------------
// Unhappy paths: jwk() middleware
// ---------------------------------------------------------------------------

test("[unhappy] jwk(): an ML-DSA token is a 401 when the allowlist is classical", async () => {
  const app = appWith({ keys: [{ ...shapedJwk("ML-DSA-65"), kid: "pq-1" }] }, ["ES256"]);
  const res = await call(app, unsignedToken("ML-DSA-65", { kid: "pq-1" }));
  assert.equal(res.status, 401);
});

test("[unhappy] jwk(): token alg and AKP JWK alg must agree", async () => {
  const app = appWith({ keys: [{ ...shapedJwk("ML-DSA-44"), kid: "pq-1" }] }, ["ML-DSA-44", "ML-DSA-65"]);
  const res = await call(app, unsignedToken("ML-DSA-65", { kid: "pq-1" }));
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /does not match JWK alg/);
});

test("[unhappy] jwk(): an ML-DSA token cannot select a classical key by kid", async () => {
  const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  // No `alg` on the EC key, so the jwk() cross-check alone would let it through.
  const ecPub = { ...(await crypto.subtle.exportKey("jwk", ec.publicKey)), kid: "ec-1" };
  const app = appWith({ keys: [ecPub] }, ["ES256", "ML-DSA-65"]);
  const res = await call(app, unsignedToken("ML-DSA-65", { kid: "ec-1" }));
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate") ?? "", /\[invalid_key\]/);
});

test("[unhappy] jwk(): a classical token cannot select an ML-DSA key by kid", needsMlDsa, async () => {
  const pq = await genPair("ML-DSA-65");
  const app = appWith({ keys: [await publicJwk(pq, "pq-1")] }, ["ES256", "ML-DSA-65"]);
  const res = await call(app, unsignedToken("ES256", { kid: "pq-1" }));
  assert.equal(res.status, 401);
});

test("[unhappy] jwk(): HS* stays refused next to ML-DSA", () => {
  assert.throws(
    () =>
      jwk({
        jwks: { keys: [] },
        algorithms: ["ML-DSA-65", "HS256" as unknown as "ML-DSA-65"],
      }),
    /symmetric \(HS\*\) algorithms are refused/,
  );
});

// ---------------------------------------------------------------------------
// Regressions from the 2026-12-14 adversarial pass
// ---------------------------------------------------------------------------

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Same bytes, different spelling: set an unused low bit of the final character. */
function nonCanonical(value: string): string {
  const last = B64URL.indexOf(value.at(-1)!);
  return value.slice(0, -1) + B64URL[last | 1];
}

async function ecPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
}

async function mintEs256(key: CryptoKey, header: Record<string, unknown> = {}): Promise<string> {
  const input = `${b64u(JSON.stringify({ alg: "ES256", typ: "JWT", ...header }))}.${b64u(
    JSON.stringify({ sub: "user-1", exp: nowSeconds() + 300 }),
  )}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input));
  return `${input}.${b64u(new Uint8Array(sig))}`;
}

test("a classical JWK still verifies next to ML-DSA in the allowlist", async () => {
  const ec = await ecPair();
  const verifier = createJwtVerifier({
    algorithms: ["ES256", "ML-DSA-65"],
    key: () => crypto.subtle.exportKey("jwk", ec.publicKey),
  });
  const { payload } = await verifier.verify(await mintEs256(ec.privateKey));
  assert.equal(payload.sub, "user-1");
});

test("[unhappy] a classical token against an AKP JWK is a JwtError, never a raw DOMException", async () => {
  for (const alg of ["ES256", "RS256", "PS256", "EdDSA"] as const) {
    for (const key of [shapedJwk("ML-DSA-65"), () => shapedJwk("ML-DSA-65")]) {
      const verifier = createJwtVerifier({ algorithms: [alg, "ML-DSA-65"], key });
      await assert.rejects(verifier.verify(unsignedToken(alg)), (err: Error & { code?: string }) => {
        assert.equal(err.name, "JwtError", `${alg}: ${err.name}: ${err.message}`);
        assert.equal(err.code, "invalid_key");
        assert.ok(!err.message.includes("AAAA"), "message must not echo the JWK");
        return true;
      });
    }
  }
});

test("[unhappy] a signer given a JWK of another key type rejects with a JwtError", async () => {
  const signer = createJwtSigner({
    alg: "ES256",
    key: shapedJwk("ML-DSA-65", { priv: "A".repeat(43) }),
    maxLifetimeSeconds: 60,
  });
  await assert.rejects(signer.sign({ exp: nowSeconds() + 30 }), { name: "JwtError", code: "invalid_key" });
});

test("a signer given a private CryptoKey signs; [unhappy] a public one is a JwtError", async () => {
  const ec = await ecPair();
  const verifier = createJwtVerifier({ algorithms: ["ES256"], key: ec.publicKey });
  const good = createJwtSigner({ alg: "ES256", key: ec.privateKey, maxLifetimeSeconds: 60 });
  await verifier.verify(await good.sign({ exp: nowSeconds() + 30 }));
  const bad = createJwtSigner({ alg: "ES256", key: ec.publicKey, maxLifetimeSeconds: 60 });
  await assert.rejects(bad.sign({ exp: nowSeconds() + 30 }), { name: "JwtError", code: "invalid_key" });
});

test("[unhappy] ML-DSA refuses a non-canonical base64url pub before the importer sees it", async () => {
  // "B" as the final character sets a bit the decoder would discard.
  for (const alg of ["ML-DSA-44", "ML-DSA-65"] as const) {
    const canonical = shapedJwk(alg);
    const key = { ...canonical, pub: canonical.pub.slice(0, -1) + "B" };
    let imports = 0;
    const subtle = crypto.subtle as SubtleCrypto & { importKey: SubtleCrypto["importKey"] };
    const original = subtle.importKey;
    subtle.importKey = function (this: SubtleCrypto, ...args: Parameters<SubtleCrypto["importKey"]>) {
      imports++;
      return (original as (...a: unknown[]) => Promise<CryptoKey>).apply(this, args);
    } as SubtleCrypto["importKey"];
    try {
      const verifier = createJwtVerifier({ algorithms: [alg], key });
      await assert.rejects(verifier.verify(unsignedToken(alg)), { code: "invalid_key" });
    } finally {
      delete (subtle as unknown as Record<string, unknown>).importKey;
    }
    assert.equal(imports, 0, `${alg}: rejected before WebCrypto`);
  }
});

test("ML-DSA: the canonical pub verifies; [unhappy] its non-canonical spelling does not", needsMlDsa, async () => {
  for (const alg of ["ML-DSA-44", "ML-DSA-65"] as const) {
    const pair = await genPair(alg);
    const jwkPub = await publicJwk(pair);
    const token = await mintRaw(alg, pair.privateKey);
    await createJwtVerifier({ algorithms: [alg], key: jwkPub }).verify(token);
    const respelled = { ...jwkPub, pub: nonCanonical(jwkPub.pub) };
    assert.notEqual(respelled.pub, jwkPub.pub);
    await assert.rejects(createJwtVerifier({ algorithms: [alg], key: respelled }).verify(token), {
      code: "invalid_key",
    });
  }
});

test("[unhappy] ML-DSA signer refuses a non-canonical base64url seed", async () => {
  // 43 characters, but the final one carries two bits beyond the 32 bytes.
  const signer = createJwtSigner({
    alg: "ML-DSA-65",
    key: shapedJwk("ML-DSA-65", { priv: "A".repeat(42) + "B" }),
    maxLifetimeSeconds: 60,
  });
  await assert.rejects(signer.sign({ exp: nowSeconds() + 30 }), { code: "invalid_key" });
});

test("a JWK with inherited members verifies; [unhappy] it never answers for another key from the cache", async () => {
  const a = await ecPair();
  const b = await ecPair();
  const jwkA = await crypto.subtle.exportKey("jwk", a.publicKey);
  const jwkB = await crypto.subtle.exportKey("jwk", b.publicKey);
  const tokenA = await mintEs256(a.privateKey);
  const tokenB = await mintEs256(b.privateKey);
  // Every member inherited: the own-member view of both objects is empty.
  let current: JsonWebKey = Object.create(jwkA) as JsonWebKey;
  const verifier = createJwtVerifier({ algorithms: ["ES256"], key: () => current });
  await verifier.verify(tokenA);
  current = Object.create(jwkB) as JsonWebKey;
  await assert.rejects(verifier.verify(tokenA), { code: "invalid_signature" });
  await verifier.verify(tokenB);
});

test("ML-DSA: [unhappy] a same-kid key swap hidden in inherited or non-enumerable members is not served from the cache", needsMlDsa, async () => {
  const a = await genPair("ML-DSA-65");
  const b = await genPair("ML-DSA-65");
  const jwkA = await publicJwk(a, "k1");
  const jwkB = await publicJwk(b, "k1");
  const tokenA = await mintRaw("ML-DSA-65", a.privateKey, { kid: "k1" });
  const tokenB = await mintRaw("ML-DSA-65", b.privateKey, { kid: "k1" });
  const hidden = (source: AkpJsonWebKey): AkpJsonWebKey => {
    const key = { kty: "AKP", alg: "ML-DSA-65", kid: "k1" } as AkpJsonWebKey;
    Object.defineProperty(key, "pub", { value: source.pub, enumerable: false });
    return key;
  };
  const shapes: Array<(source: AkpJsonWebKey) => AkpJsonWebKey> = [
    (source) => Object.create(source) as AkpJsonWebKey,
    hidden,
  ];
  for (const shape of shapes) {
    let current = shape(jwkA);
    const verifier = createJwtVerifier({ algorithms: ["ML-DSA-65"], key: () => current });
    await verifier.verify(tokenA);
    current = shape(jwkB);
    await assert.rejects(verifier.verify(tokenA), { code: "invalid_signature" });
    await verifier.verify(tokenB);
  }
});
