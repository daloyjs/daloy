/**
 * Regression tests for the two findings of the 2026-12-16 live stress run.
 *
 * 1. The in-memory stores of rateLimit(), loginThrottle() and autoBan() swept
 *    for expired entries by rescanning the whole map: on every new key, every
 *    request and every write respectively, once the map held 10,000 entries.
 *    With many live keys nothing expired, so each scan was pure cost and the
 *    work grew quadratically with distinct callers.
 * 2. The Node adapter read a declared body of up to 256 KiB before the app
 *    ran, so before authentication and outside `requestTimeoutMs`. A client
 *    that stalled mid-body was held until Node's connection timeout.
 * 3. (cluster run, same day) Nothing bounded the total held in those pre-auth
 *    buffers: 4,000 unauthenticated 64 KiB bodies got a 256 MB container
 *    OOM-killed. `bufferedBodyBudgetBytes` caps it; over budget, the body is
 *    left on the socket until the app reads it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect } from "node:net";
import { z } from "zod";
import { App, MemoryAutoBanStore, bearerAuth, loginThrottle, rateLimit } from "../src/index.js";
import { serve as serveNode } from "../src/adapters/node.js";

/**
 * Count full iterations started over any `Map` holding more than 10,000
 * entries while `run` executes. A sweep is exactly one such iteration.
 */
async function countLargeMapScans(run: () => Promise<void>): Promise<number> {
  const proto = Map.prototype as unknown as Record<PropertyKey, unknown>;
  const names: PropertyKey[] = [Symbol.iterator, "entries"];
  const originals = names.map((n) => proto[n]);
  let scans = 0;
  for (let i = 0; i < names.length; i++) {
    const original = originals[i] as (this: Map<unknown, unknown>) => unknown;
    proto[names[i]!] = function patched(this: Map<unknown, unknown>) {
      if (this.size > 10_000) scans++;
      return original.call(this);
    };
  }
  try {
    await run();
  } finally {
    for (let i = 0; i < names.length; i++) proto[names[i]!] = originals[i];
  }
  return scans;
}

function pingApp(hooks: ReturnType<typeof rateLimit>): App {
  const app = new App({ logger: false, secureHeaders: false });
  app.use(hooks);
  app.route({
    method: "GET",
    path: "/ping",
    operationId: "ping",
    responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) as any } },
    handler: async () => ({ status: 200 as const, body: { ok: true } }),
  });
  return app;
}

const keyFromHeader = (ctx: { request: Request }) => ctx.request.headers.get("x-k") ?? "none";

test("rateLimit(): 14,000 distinct live keys cost a handful of sweeps, not one per key", async () => {
  const app = pingApp(rateLimit({ windowMs: 60_000, max: 2, keyGenerator: keyFromHeader }));
  const scans = await countLargeMapScans(async () => {
    for (let i = 0; i < 14_000; i++) {
      const res = await app.request("/ping", { headers: { "x-k": "k" + i } });
      assert.equal(res.status, 200);
    }
  });
  // Before the fix: one scan per new key past 10,000, about 4,000 here.
  assert.ok(scans <= 3, `expected at most 3 sweeps, saw ${scans}`);

  // Unhappy path: the limit still holds for a key that sits among 14,000.
  const second = await app.request("/ping", { headers: { "x-k": "k7" } });
  const third = await app.request("/ping", { headers: { "x-k": "k7" } });
  assert.equal(second.status, 200);
  assert.equal(third.status, 429);
  // And another caller is not affected by it.
  assert.equal((await app.request("/ping", { headers: { "x-k": "k8" } })).status, 200);
});

test("rateLimit(): expired buckets are still swept once the map outgrows the last sweep", async () => {
  const app = pingApp(rateLimit({ windowMs: 1, max: 1, keyGenerator: keyFromHeader }));
  for (let i = 0; i < 10_050; i++) await app.request("/ping", { headers: { "x-k": "old" + i } });
  await new Promise((r) => setTimeout(r, 5));
  // Every earlier bucket has expired; the next growth past the threshold sweeps them.
  const scans = await countLargeMapScans(async () => {
    for (let i = 0; i < 10_050; i++) await app.request("/ping", { headers: { "x-k": "new" + i } });
  });
  assert.ok(scans >= 1, "expected at least one sweep of the expired buckets");
  assert.ok(scans <= 4, `expected a handful of sweeps, saw ${scans}`);
  // A swept key starts a fresh window.
  assert.equal((await app.request("/ping", { headers: { "x-k": "old1" } })).status, 200);
});

test("loginThrottle(): requests from 12,000 distinct clients do not rescan the buckets each time", async () => {
  const app = pingApp(
    loginThrottle({ groupId: "stress-fix", windowMs: 60_000, max: 3, delayMs: 0, keyGenerator: keyFromHeader })
  );
  const scans = await countLargeMapScans(async () => {
    for (let i = 0; i < 12_000; i++) {
      const res = await app.request("/ping", { headers: { "x-k": "c" + i } });
      assert.equal(res.status, 200);
    }
    // Before the fix every one of these repeat requests scanned 12,000 buckets.
    for (let i = 0; i < 300; i++) await app.request("/ping", { headers: { "x-k": "c" + (i % 100) } });
  });
  // rateLimit's own store and the slowdown map each sweep at most a few times.
  assert.ok(scans <= 6, `expected at most 6 sweeps, saw ${scans}`);

  // Unhappy path: the throttle still locks a client out after `max` attempts.
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) statuses.push((await app.request("/ping", { headers: { "x-k": "attacker" } })).status);
  assert.deepEqual(statuses, [200, 200, 200, 429]);
});

test("MemoryAutoBanStore: 12,000 strikes cost a handful of sweeps and no live record is lost", async () => {
  const store = new MemoryAutoBanStore();
  const policy = { windowMs: 60_000, maxStrikes: 2, banMs: 60_000 } as Parameters<MemoryAutoBanStore["strike"]>[1];
  const now = Date.now();
  const scans = await countLargeMapScans(async () => {
    for (let i = 0; i < 12_000; i++) await store.strike("ip" + i, policy, now);
    for (let i = 0; i < 500; i++) await store.set("extra" + i, { strikes: 1, windowStartMs: now } as never, 60_000);
  });
  // Before the fix: one scan per write past 10,000, about 2,500 here.
  assert.ok(scans <= 3, `expected at most 3 sweeps, saw ${scans}`);
  // Unhappy path: sweeping must never evict a record that has not expired.
  assert.notEqual(await store.get("ip0"), undefined);
  assert.notEqual(await store.get("ip11999"), undefined);
  // And an expired record is still treated as absent.
  await store.set("gone", { strikes: 1, windowStartMs: now } as never, 1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await store.get("gone"), undefined);
});

// ---------- Node adapter: stalled bodies ----------

async function startServer(app: App, opts: Parameters<typeof serveNode>[1] = {}) {
  const handle = serveNode(app, { port: 0, hostname: "127.0.0.1", handleSignals: false, ...opts });
  await once(handle.server, "listening");
  return { handle, port: handle.port };
}

interface RawResult {
  text: string;
  firstByteMs: number | undefined;
  closedMs: number | undefined;
}

/** Open a socket, write `parts` at their delays, and record response/close times. */
function rawExchange(port: number, parts: ReadonlyArray<readonly [delayMs: number, data: string]>, waitMs: number) {
  return new Promise<RawResult>((resolve) => {
    const started = Date.now();
    const out: RawResult = { text: "", firstByteMs: undefined, closedMs: undefined };
    const socket = connect(port, "127.0.0.1");
    const timers: NodeJS.Timeout[] = [];
    socket.on("connect", () => {
      for (const [delay, data] of parts) {
        timers.push(setTimeout(() => { if (!socket.destroyed) socket.write(data); }, delay));
      }
    });
    socket.on("data", (chunk) => {
      out.firstByteMs ??= Date.now() - started;
      out.text += chunk.toString("latin1");
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      out.closedMs ??= Date.now() - started;
    });
    setTimeout(() => {
      for (const t of timers) clearTimeout(t);
      socket.destroy();
      resolve(out);
    }, waitMs);
  });
}

const postHead = (path: string, length: number, extra = "") =>
  `POST ${path} HTTP/1.1\r\nHost: t\r\nUser-Agent: t\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\n${extra}\r\n`;

function echoApp(opts: ConstructorParameters<typeof App>[0] = {}): App {
  const app = new App({ logger: false, secureHeaders: false, ...opts });
  app.route({
    method: "POST",
    path: "/echo",
    operationId: "echoStress",
    public: true,
    request: { body: z.object({ value: z.string() }).strict() as any },
    responses: { 200: { description: "ok", body: z.object({ length: z.number(), tail: z.string() }) as any } },
    handler: async ({ body }) => {
      const value = (body as { value: string }).value;
      return { status: 200 as const, body: { length: value.length, tail: value.slice(-6) } };
    },
  });
  return app;
}

test("node adapter: a stalled unauthenticated body is answered 401 without waiting for the body", async () => {
  const app = echoApp({ requireAuth: true });
  app.use(bearerAuth({ validate: (token) => token === "good-token-good-token" }));
  app.route({
    method: "POST",
    path: "/secure",
    operationId: "secureStress",
    request: { body: z.object({ value: z.string() }).strict() as any },
    responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) as any } },
    handler: async () => ({ status: 200 as const, body: { ok: true } }),
  });
  const { handle, port } = await startServer(app);
  try {
    // Declares 5,000 bytes, sends 12, then holds the connection.
    const res = await rawExchange(port, [[0, postHead("/secure", 5_000) + '{"value":"aa']], 3_500);
    assert.match(res.text, /^HTTP\/1\.1 401 /);
    // Before the fix the first byte came from Node's 30 s connection timeout.
    assert.ok(res.firstByteMs !== undefined && res.firstByteMs < 2_000, `401 after ${res.firstByteMs}ms`);
    assert.match(res.text, /connection: close/i);
    assert.ok(res.closedMs !== undefined && res.closedMs < 3_400, "server closes the half-sent upload");
  } finally {
    await handle.close();
  }
});

test("node adapter: requestTimeoutMs covers a body that stalls mid-upload", async () => {
  const { handle, port } = await startServer(echoApp({ requestTimeoutMs: 300 }));
  try {
    const res = await rawExchange(port, [[0, postHead("/echo", 5_000) + '{"value":"aa']], 3_500);
    assert.match(res.text, /^HTTP\/1\.1 408 /);
    assert.match(res.text, /Request exceeded 300ms/);
    assert.ok(res.firstByteMs !== undefined && res.firstByteMs < 2_000, `408 after ${res.firstByteMs}ms`);
    assert.ok(res.closedMs !== undefined && res.closedMs < 3_400, "connection is not left open");
  } finally {
    await handle.close();
  }
});

test("node adapter: a slow body that resumes after the stall window arrives intact", async () => {
  const { handle, port } = await startServer(echoApp());
  try {
    const value = "x".repeat(4_000) + "TAIL99";
    const body = JSON.stringify({ value });
    // One chunk before the stall (zero-copy prefix), the rest well after it.
    const one = await rawExchange(
      port,
      [[0, postHead("/echo", body.length, "Connection: close\r\n") + body.slice(0, 700)], [1_100, body.slice(700)]],
      2_600
    );
    assert.match(one.text, /^HTTP\/1\.1 200 /);
    assert.match(one.text, /"length":4006,"tail":"TAIL99"/);
    // Two chunks before the stall (copied prefix), the rest after it.
    const two = await rawExchange(
      port,
      [
        [0, postHead("/echo", body.length, "Connection: close\r\n") + body.slice(0, 300)],
        [120, body.slice(300, 900)],
        [1_100, body.slice(900)],
      ],
      2_600
    );
    assert.match(two.text, /^HTTP\/1\.1 200 /);
    assert.match(two.text, /"length":4006,"tail":"TAIL99"/);
  } finally {
    await handle.close();
  }
});

test("node adapter: a prompt body still takes the fast path and keeps the connection alive", async () => {
  const { handle, port } = await startServer(echoApp());
  try {
    const body = JSON.stringify({ value: "hello!" });
    const twice = postHead("/echo", body.length) + body;
    // Two requests on one socket: the second only works if the first left it open.
    const res = await rawExchange(port, [[0, twice], [150, twice]], 900);
    assert.equal([...res.text.matchAll(/HTTP\/1\.1 200 /g)].length, 2);
    assert.doesNotMatch(res.text, /connection: close/i);
    assert.equal(res.closedMs, undefined);
  } finally {
    await handle.close();
  }
});

test("node adapter: an over-limit upload is answered 413 and the connection is closed, not drained", async () => {
  const { handle, port } = await startServer(echoApp({ bodyLimitBytes: 1_024 }));
  try {
    // Declares 1 MiB against a 1 KiB limit and keeps sending slowly.
    const res = await rawExchange(
      port,
      [[0, postHead("/echo", 1_048_576) + "a".repeat(2_000)], [400, "a".repeat(2_000)], [800, "a".repeat(2_000)]],
      3_000
    );
    assert.match(res.text, /^HTTP\/1\.1 413 /);
    assert.match(res.text, /connection: close/i);
    assert.ok(res.closedMs !== undefined && res.closedMs < 2_800, "server stops reading the rejected upload");
  } finally {
    await handle.close();
  }
});

// ---------- Node adapter: pre-buffer byte budget ----------

function securedEchoApp(opts: ConstructorParameters<typeof App>[0] = {}): App {
  const app = echoApp({ requireAuth: true, ...opts });
  app.use(bearerAuth({ validate: (token) => token === "good-token-good-token" }));
  app.route({
    method: "POST",
    path: "/secure",
    operationId: "secureBudget",
    request: { body: z.object({ value: z.string() }).strict() as any },
    responses: { 200: { description: "ok", body: z.object({ length: z.number() }) as any } },
    handler: async ({ body }) => ({ status: 200 as const, body: { length: (body as { value: string }).value.length } }),
  });
  return app;
}

const AUTH = "Authorization: Bearer good-token-good-token\r\n";

test("node adapter: over the pre-buffer budget, a complete body is still served and the connection kept", async () => {
  // Budget of 100 bytes: every body below is over it and takes the deferred path.
  const { handle, port } = await startServer(securedEchoApp(), { bufferedBodyBudgetBytes: 100 });
  try {
    const body = JSON.stringify({ value: "v".repeat(3_000) });
    const one = postHead("/secure", body.length, AUTH) + body;
    const res = await rawExchange(port, [[0, one], [150, one]], 900);
    assert.equal([...res.text.matchAll(/HTTP\/1\.1 200 /g)].length, 2);
    assert.equal([...res.text.matchAll(/"length":3000/g)].length, 2);
    assert.doesNotMatch(res.text, /connection: close/i);
  } finally {
    await handle.close();
  }
});

test("node adapter: over the budget, an unauthenticated body is refused at once and never read", async () => {
  const { handle, port } = await startServer(securedEchoApp(), { bufferedBodyBudgetBytes: 0 });
  try {
    // Declares 5,000 bytes, sends 12, holds. In budget this waits out the 500 ms stall window.
    const res = await rawExchange(port, [[0, postHead("/secure", 5_000) + '{"value":"aa']], 2_000);
    assert.match(res.text, /^HTTP\/1\.1 401 /);
    assert.ok(res.firstByteMs !== undefined && res.firstByteMs < 350, `401 after ${res.firstByteMs}ms`);
    assert.match(res.text, /connection: close/i);
    assert.ok(res.closedMs !== undefined && res.closedMs < 1_900, "the unread upload is cut off");
  } finally {
    await handle.close();
  }
});

test("node adapter: the budget counts bodies in progress and is given back when they finish", async () => {
  const { handle, port } = await startServer(securedEchoApp(), { bufferedBodyBudgetBytes: 1_000 });
  try {
    const partial = (len: number) => postHead("/secure", len) + '{"value":"aa';
    // A holds 900 of the 1,000 bytes. B (500) no longer fits, so it is not pre-buffered: instant 401.
    const [a, b] = await Promise.all([
      rawExchange(port, [[0, partial(900)]], 1_600),
      rawExchange(port, [[60, partial(500)]], 1_600),
    ]);
    assert.match(a.text, /^HTTP\/1\.1 401 /);
    assert.match(b.text, /^HTTP\/1\.1 401 /);
    assert.ok(a.firstByteMs !== undefined && a.firstByteMs >= 450, `A waited the stall window (${a.firstByteMs}ms)`);
    assert.ok(b.firstByteMs !== undefined && b.firstByteMs < 400, `B answered without waiting (${b.firstByteMs}ms)`);
    // A is gone, so its 900 bytes are back: the same request is pre-buffered again.
    const c = await rawExchange(port, [[0, partial(900)]], 1_600);
    assert.match(c.text, /^HTTP\/1\.1 401 /);
    assert.ok(c.firstByteMs !== undefined && c.firstByteMs >= 450, `budget was released (${c.firstByteMs}ms)`);
    // And completed bodies release theirs too: twenty 900-byte bodies in a row all fit.
    const body = JSON.stringify({ value: "v".repeat(900 - 12) });
    assert.equal(body.length, 900);
    for (let i = 0; i < 20; i++) {
      const ok = await rawExchange(port, [[0, postHead("/secure", 900, AUTH + "Connection: close\r\n") + body]], 250);
      assert.match(ok.text, /^HTTP\/1\.1 200 /);
    }
    const d = await rawExchange(port, [[0, partial(900)]], 1_600);
    assert.ok(d.firstByteMs !== undefined && d.firstByteMs >= 450, `still in budget after 20 bodies (${d.firstByteMs}ms)`);
  } finally {
    await handle.close();
  }
});

test("node adapter: bodyLimitBytes is still enforced on the over-budget path", async () => {
  const { handle, port } = await startServer(securedEchoApp({ bodyLimitBytes: 1_024 }), { bufferedBodyBudgetBytes: 0 });
  try {
    const big = JSON.stringify({ value: "v".repeat(2_000) });
    const res = await rawExchange(port, [[0, postHead("/secure", big.length, AUTH) + big]], 1_500);
    assert.match(res.text, /^HTTP\/1\.1 413 /);
    const small = JSON.stringify({ value: "ok" });
    const fine = await rawExchange(port, [[0, postHead("/secure", small.length, AUTH + "Connection: close\r\n") + small]], 400);
    assert.match(fine.text, /^HTTP\/1\.1 200 /);
  } finally {
    await handle.close();
  }
});

test("node adapter: bufferedBodyBudgetBytes must be a finite non-negative number", () => {
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "64" as unknown as number]) {
    assert.throws(
      () => serveNode(echoApp(), { port: 0, handleSignals: false, bufferedBodyBudgetBytes: bad }),
      /bufferedBodyBudgetBytes must be a finite non-negative number/
    );
  }
});
