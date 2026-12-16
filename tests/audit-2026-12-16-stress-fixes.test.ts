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
 * 4. The early-answer close added for finding 2 destroyed the socket the moment
 *    the response was flushed (Node does that for `Connection: close`), not
 *    after the intended grace. Closing with request bytes unread resets the
 *    connection, and a client still uploading lost the `401` / `413` it was
 *    sent. It is now a lingering close.
 * 5. `serve()` could not raise Node's listen backlog of 511, so a burst of
 *    more simultaneous connections than that was partly reset before accept.
 * 6. (Deno run) The in-memory rate-limit store returned its live bucket. The
 *    limiter reads it after an `await`, so requests whose hits landed in the
 *    same tick all saw the final count: 200 concurrent calls against a limit
 *    of 5 admitted 1 on Deno, and 0 of 50 in the same-tick case below.
 * 8. (rolling-restart run) `close()` waited on `server.close()` with no bound,
 *    and `server.close()` stops Node's header/request timeout checks: one
 *    client holding a half-sent request kept the process alive until SIGKILL.
 * 9. A request whose deadline answered mid-upload stayed "in flight" for 10x
 *    the timeout after its connection had closed, holding any concurrency slot.
 * 7. (cluster run) A rate-limit or idempotency store that failed answered
 *    `500`, the status of an application bug. It is a dependency outage: `503`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { Server as HttpServer } from "node:http";
import { connect } from "node:net";
import { z } from "zod";
import { App, MemoryAutoBanStore, bearerAuth, idempotency, loginThrottle, rateLimit } from "../src/index.js";
import { serve as serveNode } from "../src/adapters/node.js";
import { serve as serveDeno } from "../src/adapters/deno.js";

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

/** A limiter behind an awaited step, the way an auth lookup or session read precedes it. */
function limitedBehindAwait(hooks: ReturnType<typeof rateLimit>): App {
  const app = new App({ logger: false, secureHeaders: false });
  app.use({ beforeHandle: async () => { await Promise.resolve(); return undefined; } });
  app.use(hooks);
  app.route({
    method: "GET",
    path: "/ping",
    operationId: "pingBehindAwait",
    responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) as any } },
    handler: async () => ({ status: 200 as const, body: { ok: true } }),
  });
  return app;
}

test("rateLimit(): requests processed in the same tick each get their own count", async () => {
  const app = limitedBehindAwait(rateLimit({ windowMs: 60_000, max: 5, keyGenerator: () => "one-caller" }));
  // 50 requests started together: their hits reach the store back to back.
  const responses = await Promise.all(Array.from({ length: 50 }, () => app.request("/ping")));
  const admitted = responses.filter((r) => r.status === 200);
  // Before the fix every one of them read the bucket's final count (50) and all 50 got 429.
  assert.equal(admitted.length, 5, "exactly the limit is admitted");
  assert.equal(responses.filter((r) => r.status === 429).length, 45);
  assert.deepEqual(
    admitted.map((r) => r.headers.get("x-ratelimit-remaining")).sort(),
    ["0", "1", "2", "3", "4"],
    "each admitted request reports its own remaining budget"
  );
  // Unhappy path: the window is spent, so the next caller on that key is refused.
  assert.equal((await app.request("/ping")).status, 429);
});

test("loginThrottle(): same-tick attempts are counted one by one, not all as the last", async () => {
  const app = limitedBehindAwait(
    loginThrottle({ groupId: "same-tick", windowMs: 60_000, max: 3, delayMs: 0, keyGenerator: () => "one-client" })
  );
  const responses = await Promise.all(Array.from({ length: 30 }, () => app.request("/ping")));
  assert.equal(responses.filter((r) => r.status === 200).length, 3);
  assert.equal(responses.filter((r) => r.status === 429).length, 27);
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

// ---------- Node adapter: lingering close and listen backlog ----------

test("node adapter: an early 401 half-closes and lingers so a client still uploading can read it", async () => {
  const { handle, port } = await startServer(securedEchoApp(), { bufferedBodyBudgetBytes: 0 });
  try {
    const seen = await new Promise<{ text: string; respMs?: number; finMs?: number; errMs?: number; closeMs?: number }>(
      (resolve) => {
        const started = Date.now();
        const out: { text: string; respMs?: number; finMs?: number; errMs?: number; closeMs?: number } = { text: "" };
        // allowHalfOpen: keep our side open after the server's FIN, as an uploading client does.
        const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
        let pump: NodeJS.Timeout | undefined;
        socket.on("connect", () => {
          socket.write(postHead("/secure", 500_000) + '{"value":"aa');
          pump = setInterval(() => { if (!socket.destroyed) socket.write("a".repeat(512)); }, 40);
        });
        socket.on("data", (c) => { out.respMs ??= Date.now() - started; out.text += c.toString("latin1"); });
        socket.on("end", () => { out.finMs ??= Date.now() - started; });
        socket.on("error", () => { out.errMs ??= Date.now() - started; });
        socket.on("close", () => { out.closeMs ??= Date.now() - started; });
        setTimeout(() => { clearInterval(pump); socket.destroy(); resolve(out); }, 2_600);
      }
    );
    assert.match(seen.text, /^HTTP\/1\.1 401 /);
    assert.match(seen.text, /connection: close/i);
    assert.ok(seen.respMs !== undefined && seen.finMs !== undefined, "response then FIN");
    assert.ok(seen.finMs - seen.respMs < 300, `write side closed right after the response (${seen.finMs - seen.respMs}ms)`);
    // Before the fix the socket was destroyed with the response: the upload hit a reset within milliseconds.
    const cut = Math.min(seen.errMs ?? Infinity, seen.closeMs ?? Infinity);
    assert.ok(cut - seen.respMs >= 700, `upload kept being accepted during the grace (cut after ${cut - seen.respMs}ms)`);
    assert.ok(cut - seen.respMs <= 2_000, `and the socket was cut once the grace ended (${cut - seen.respMs}ms)`);
  } finally {
    await handle.close();
  }
});

test("node adapter: a request pipelined behind a lingering close is never run", async () => {
  const app = securedEchoApp();
  let ran = 0;
  app.route({
    method: "POST",
    path: "/count",
    operationId: "countPipelined",
    request: { body: z.object({ value: z.string() }).strict() as any },
    responses: { 200: { description: "ok", body: z.object({ ran: z.number() }) as any } },
    handler: async () => ({ status: 200 as const, body: { ran: ++ran } }),
  });
  const { handle, port } = await startServer(app, { bufferedBodyBudgetBytes: 0 });
  try {
    const rest = "a".repeat(300 - 12);
    const body = JSON.stringify({ value: "x" });
    const pipelined = postHead("/count", body.length, AUTH) + body;
    // Unauthenticated upload is refused early; the client then finishes it and pipelines a valid request.
    // allowHalfOpen keeps the client writing after the server's FIN, which is what reaches the parser.
    const res = await new Promise<{ text: string }>((resolve) => {
      const out = { text: "" };
      const socket = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
      let sentRest = false;
      socket.on("connect", () => socket.write(postHead("/secure", 300) + '{"value":"aa'));
      socket.on("data", (c) => {
        out.text += c.toString("latin1");
        if (!sentRest) {
          sentRest = true;
          socket.write(rest + pipelined);
        }
      });
      socket.on("error", () => {});
      setTimeout(() => { socket.destroy(); resolve(out); }, 700);
    });
    assert.equal([...res.text.matchAll(/HTTP\/1\.1 /g)].length, 1, "exactly one response on the connection");
    assert.match(res.text, /^HTTP\/1\.1 401 /);
    assert.equal(ran, 0, "the pipelined handler did not run");
    // The same request on its own connection is served: the route itself works.
    const alone = await rawExchange(port, [[0, postHead("/count", body.length, AUTH + "Connection: close\r\n") + body]], 400);
    assert.match(alone.text, /^HTTP\/1\.1 200 /);
    assert.equal(ran, 1);
  } finally {
    await handle.close();
  }
});

test("node adapter: serve({ backlog }) is passed to listen() and validated", async () => {
  const proto = HttpServer.prototype as unknown as { listen: (...a: unknown[]) => unknown };
  const calls: unknown[][] = [];
  const inherited = proto.listen;
  proto.listen = function patched(this: unknown, ...args: unknown[]) {
    calls.push(args);
    return inherited.apply(this, args);
  };
  try {
    const withBacklog = await startServer(echoApp(), { backlog: 2_048 });
    const without = await startServer(echoApp());
    try {
      assert.deepEqual(calls[0], [0, "127.0.0.1", 2_048]);
      assert.deepEqual(calls[1], [0, "127.0.0.1"]);
      const body = JSON.stringify({ value: "hello!" });
      const res = await rawExchange(withBacklog.port, [[0, postHead("/echo", body.length, "Connection: close\r\n") + body]], 400);
      assert.match(res.text, /^HTTP\/1\.1 200 /);
    } finally {
      await withBacklog.handle.close();
      await without.handle.close();
    }
  } finally {
    delete (proto as { listen?: unknown }).listen;
  }
  for (const bad of [0, -1, 1.5, Number.NaN, "511" as unknown as number]) {
    assert.throws(
      () => serveNode(echoApp(), { port: 0, handleSignals: false, backlog: bad }),
      /backlog must be a positive integer/
    );
  }
});

// ---------- Store outages answer 503 ----------

function captureLogs() {
  const errors: Array<Record<string, unknown>> = [];
  const noop = () => {};
  const logger: Record<string, unknown> = {
    error: (fields: Record<string, unknown>) => { errors.push(fields); },
    warn: noop, info: noop, debug: noop, trace: noop, fatal: noop,
  };
  logger.child = () => logger;
  return { errors, logger };
}

test("rateLimit(): a store that throws answers 503, not 500, and the cause is logged", async () => {
  const { errors, logger } = captureLogs();
  let down = false;
  const counts = new Map<string, number>();
  const app = new App({ logger: logger as never, secureHeaders: false });
  app.use(
    rateLimit({
      windowMs: 60_000,
      max: 2,
      keyGenerator: () => "k",
      store: {
        async hit(key: string, windowMs: number) {
          if (down) throw new Error("ECONNREFUSED redis:6379");
          const count = (counts.get(key) ?? 0) + 1;
          counts.set(key, count);
          return { count, resetMs: Date.now() + windowMs };
        },
      },
    })
  );
  let handled = 0;
  app.route({
    method: "GET",
    path: "/ping",
    operationId: "pingStoreDown",
    responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) as any } },
    handler: async () => { handled++; return { status: 200 as const, body: { ok: true } }; },
  });
  assert.equal((await app.request("/ping")).status, 200);
  down = true;
  const res = await app.request("/ping");
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(((await res.json()) as { type: string }).type, "https://daloyjs.dev/errors/service-unavailable");
  assert.equal(handled, 1, "a request the limiter could not count never reaches the handler");
  const logged = errors.at(-1)?.err as { name?: string; cause?: { message?: string } } | undefined;
  assert.equal(logged?.name, "ServiceUnavailableError");
  assert.match(String(logged?.cause?.message), /ECONNREFUSED/);
  // Unhappy path stays intact once the store is back: the limit still applies.
  down = false;
  assert.equal((await app.request("/ping")).status, 200);
  assert.equal((await app.request("/ping")).status, 429);
});

test("idempotency(): a failed reservation answers 503 and the handler does not run", async () => {
  const { logger } = captureLogs();
  const records = new Map<string, never>();
  let down = true;
  let handled = 0;
  const app = new App({ logger: logger as never, secureHeaders: false });
  app.route({
    method: "POST",
    path: "/pay",
    operationId: "payStoreDown",
    hooks: idempotency({
      requireKey: true,
      scope: () => "caller-1",
      store: {
        reserve(key: string, record: never) {
          if (down) throw new Error("redis command timeout");
          const existing = records.get(key);
          if (existing) return existing;
          records.set(key, record);
          return null;
        },
        complete(key: string, record: never) { records.set(key, record); },
        release(key: string) { records.delete(key); },
      },
    }),
    request: { body: z.object({ amount: z.number() }).strict() as any },
    responses: { 201: { description: "created", body: z.object({ n: z.number() }) as any } },
    handler: async () => ({ status: 201 as const, body: { n: ++handled } }),
  });
  const send = () =>
    app.request("/pay", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "key-1" },
      body: JSON.stringify({ amount: 5 }),
    });
  const refused = await send();
  assert.equal(refused.status, 503);
  assert.equal(handled, 0, "no reservation, no handler run");
  // Store back: the same key now runs once and replays.
  down = false;
  const first = await send();
  const replay = await send();
  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(handled, 1);
});

// ---------- Shutdown is bounded ----------

/** Open a socket, write `data`, and keep it open; resolves once connected and written. */
async function hold(port: number, data: string) {
  const socket = connect(port, "127.0.0.1");
  let text = "";
  socket.on("data", (c) => (text += c.toString("latin1")));
  socket.on("error", () => {});
  await once(socket, "connect");
  if (data) socket.write(data);
  await new Promise((r) => setTimeout(r, 60));
  return { socket, text: () => text };
}

async function timeClose(handle: { close(): Promise<void> }): Promise<number> {
  const started = Date.now();
  await handle.close();
  return Date.now() - started;
}

test("node adapter: a half-sent request head does not hold shutdown open", async () => {
  const { handle, port } = await startServer(echoApp());
  const held = await hold(port, "GET /nope HTTP/1.1\r\nHost: t\r\nX-Slow: 1\r\n");
  const closed = once(held.socket, "close");
  const took = await timeClose(handle);
  // Before the fix this never settled (the test would hit its timeout).
  assert.ok(took < 1_000, `close() took ${took} ms`);
  await closed;
  assert.equal(held.text(), "", "a connection owed nothing is closed, not answered");
});

test("node adapter: a body still arriving at shutdown is answered 503 at once", async () => {
  const { handle, port } = await startServer(echoApp());
  const held = await hold(port, postHead("/echo", 500) + '{"value":"');
  const clientClosed = once(held.socket, "close");
  const took = await timeClose(handle);
  assert.ok(took < 1_500, `close() took ${took} ms`);
  await clientClosed;
  assert.match(held.text(), /^HTTP\/1\.1 503 /);
  assert.match(held.text(), /connection: close/i);
  held.socket.destroy();
});

function slowApp(handlerMs: number): App {
  const app = new App({ logger: false, secureHeaders: false });
  app.route({
    method: "GET",
    path: "/slow",
    operationId: "slowShutdown",
    public: true,
    responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) as any } },
    handler: async () => {
      await new Promise((r) => setTimeout(r, handlerMs));
      return { status: 200 as const, body: { ok: true } };
    },
  });
  return app;
}

test("node adapter: a request in flight at shutdown still completes inside the budget", async () => {
  const { handle, port } = await startServer(slowApp(300), { shutdownTimeoutMs: 5_000 });
  const held = await hold(port, "GET /slow HTTP/1.1\r\nHost: t\r\n\r\n");
  const clientClosed = once(held.socket, "close");
  const took = await timeClose(handle);
  // The server side is closed; let the client finish reading what was sent.
  await clientClosed;
  assert.match(held.text(), /^HTTP\/1\.1 200 /, "the in-flight request was served, not cut");
  assert.match(held.text(), /"ok":true/);
  assert.ok(took >= 150 && took < 2_000, `close() took ${took} ms`);
});

test("node adapter: work that outlives shutdownTimeoutMs is cut at the budget and close() settles", async () => {
  const { handle, port } = await startServer(slowApp(3_000), { shutdownTimeoutMs: 300 });
  const held = await hold(port, "GET /slow HTTP/1.1\r\nHost: t\r\n\r\n");
  const closed = once(held.socket, "close");
  const took = await timeClose(handle);
  assert.ok(took >= 250 && took < 1_500, `close() took ${took} ms`);
  await closed;
  assert.equal(held.text(), "", "the overdue request got no response");
});

test("node adapter: a request the deadline gave up on mid-upload stops counting once its connection closes", async () => {
  const app = echoApp({ requestTimeoutMs: 300 });
  const { handle, port } = await startServer(app);
  const inflight = () => (app as unknown as { inflight: number }).inflight;
  try {
    // 1 MB declared: streaming path, the app's own body read is what stalls.
    const res = await rawExchange(port, [[0, postHead("/echo", 1_000_000) + '{"value":"']], 1_800);
    assert.match(res.text, /^HTTP\/1\.1 408 /);
    assert.ok(res.closedMs !== undefined && res.closedMs < 1_700, "connection closed after the 408");
    // Before the fix the read never settled: still 1 here, for 10x the timeout.
    assert.equal(inflight(), 0);
  } finally {
    await handle.close();
  }
});

// ---------- Deno: shutdown is bounded too ----------

/** Minimal `Deno` stand-in whose graceful stop settles when `release()` is called. */
function fakeDeno() {
  let release = () => {};
  const signals = new Map<string, () => void>();
  const exits: number[] = [];
  (globalThis as any).Deno = {
    serve: () => ({ shutdown: () => new Promise<void>((resolve) => { release = resolve; }) }),
    addSignalListener: (sig: string, fn: () => void) => signals.set(sig, fn),
    removeSignalListener: (sig: string) => signals.delete(sig),
    exit: (code: number) => { exits.push(code); },
  };
  return { signals, exits, release: () => release(), restore: () => { delete (globalThis as any).Deno; } };
}

test("deno adapter: shutdown() settles at the budget when a connection never closes", async () => {
  const deno = fakeDeno();
  try {
    const handle = serveDeno(new App({ logger: false }), { shutdownTimeoutMs: 200, handleSignals: false });
    const started = Date.now();
    await handle.shutdown(); // the fake graceful stop never settles
    const took = Date.now() - started;
    assert.ok(took >= 150 && took < 1_500, `shutdown() took ${took} ms`);
    assert.deepEqual(deno.exits, [], "a manual shutdown never exits the process");
  } finally {
    deno.restore();
  }
});

test("deno adapter: a graceful stop that finishes in time is not delayed, and SIGTERM exits afterwards", async () => {
  const deno = fakeDeno();
  try {
    serveDeno(new App({ logger: false }), { shutdownTimeoutMs: 5_000 });
    const started = Date.now();
    deno.signals.get("SIGTERM")!();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(deno.exits, [], "still waiting on the graceful stop");
    deno.release();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(deno.exits, [0]);
    assert.ok(Date.now() - started < 1_000);
  } finally {
    deno.restore();
  }
});
