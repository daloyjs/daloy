/**
 * JWT header and payload are parsed before the signature is checked, so the
 * text handed to `JSON.parse` comes from anyone who can send a request. It is
 * now bounded in nesting depth first, like request bodies (`jsonMaxDepth`).
 * Prompted by CVE-2026-143945 (memory corruption in `JSON.parse` on deeply
 * nested malformed input, Node.js 26 before 26.15.1): the body parser already
 * kept such input away from the engine, the JWT path did not.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createJwtSigner, createJwtVerifier, JwtError } from "../src/index.js";

const key = new TextEncoder().encode("k".repeat(48));
const signer = createJwtSigner({ alg: "HS256", key, maxLifetimeSeconds: 7200 });
const verifier = createJwtVerifier({ algorithms: ["HS256"], key, issuer: "https://idp.example", audience: "api" });
const b64 = (s: string) => Buffer.from(s).toString("base64url");

function claims(extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return { sub: "u1", iss: "https://idp.example", aud: "api", iat: now, exp: now + 600, ...extra };
}

/** `levels` arrays inside one another, so a payload carrying it nests `levels + 1` deep. */
function nested(levels: number): unknown {
  let value: unknown = "leaf";
  for (let i = 0; i < levels; i++) value = [value];
  return value;
}

/** Run `fn` and return the deepest bracket nesting of any text given to `JSON.parse`. */
async function deepestParsed(fn: () => Promise<unknown>): Promise<number> {
  const real = JSON.parse;
  let deepest = 0;
  JSON.parse = function patched(this: unknown, text: string, reviver?: Parameters<typeof real>[1]) {
    if (typeof text === "string") {
      let depth = 0;
      for (const ch of text) {
        if (ch === "[" || ch === "{") deepest = Math.max(deepest, ++depth);
        else if (ch === "]" || ch === "}") depth--;
      }
    }
    return real.call(this, text, reviver);
  } as typeof JSON.parse;
  try {
    await fn().catch(() => {});
  } finally {
    JSON.parse = real;
  }
  return deepest;
}

const invalid = (err: unknown) => err instanceof JwtError && err.code === "invalid_token";

test("jwt: ordinary nested claims still verify", async () => {
  const token = await signer.sign(claims({ realm_access: { roles: ["admin", "ops"] }, cnf: { jwk: { kty: "OKP" } } }));
  const verified = await verifier.verify(token);
  assert.deepEqual((verified.payload as { realm_access: unknown }).realm_access, { roles: ["admin", "ops"] });
});

test("jwt: a payload nested exactly 32 deep verifies; brackets inside a string do not count", async () => {
  const atLimit = await signer.sign(claims({ deep: nested(31) }));
  assert.equal((await verifier.verify(atLimit)).payload.sub, "u1");
  const inString = await signer.sign(claims({ note: "[".repeat(500) + '"{' }));
  assert.equal((await verifier.verify(inString)).payload.sub, "u1");
});

test("jwt: a correctly signed payload nested 33 deep is refused before JSON.parse", async () => {
  const token = await signer.sign(claims({ deep: nested(32) }));
  await assert.rejects(() => verifier.verify(token), invalid);
  assert.ok((await deepestParsed(() => verifier.verify(token))) <= 2, "the deep payload never reached JSON.parse");
});

test("jwt: an unsigned token with a header nested 11,000 deep never reaches JSON.parse", async () => {
  // 14.6 KB, which fits under the Node adapter's 16 KiB header cap.
  const token = `${b64("[".repeat(11_000))}.${b64("{}")}.x`;
  await assert.rejects(() => verifier.verify(token), invalid);
  assert.equal(await deepestParsed(() => verifier.verify(token)), 0);
});

test("jwt: a deep payload behind a plausible header is refused the same way", async () => {
  const header = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const token = `${header}.${b64('{"a":'.repeat(5_000))}.x`;
  await assert.rejects(() => verifier.verify(token), invalid);
  assert.ok((await deepestParsed(() => verifier.verify(token))) <= 1, "only the shallow header was parsed");
});
