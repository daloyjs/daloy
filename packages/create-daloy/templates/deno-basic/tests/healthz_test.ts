import { assertEquals, assertThrows } from "jsr:@std/assert@^1.0.0";
import { z } from "zod";
import { buildApp } from "../src/build-app.ts";

Deno.test("GET /healthz returns 200", async () => {
  const app = buildApp();
  const res = await app.request("/healthz");
  assertEquals(res.status, 200);
  const body = (await res.json()) as { ok: boolean; runtime: string };
  assertEquals(body.ok, true);
  assertEquals(body.runtime, "deno");
});

// Unhappy path: an unregistered route is rejected with 404 (problem+json).
Deno.test("unknown route returns 404", async () => {
  const app = buildApp();
  const res = await app.request("/__not_a_route__");
  assertEquals(res.status, 404);
});

// Unhappy path: `requireAuth: true` refuses, at registration, a route that
// has no auth hook and is not marked `public: true`.
Deno.test("a route nothing authenticates is refused", () => {
  const app = buildApp();
  assertThrows(
    () =>
      app.get(
        "/__unprotected__",
        {
          operationId: "unprotected",
          responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) } },
        },
        async () => ({ status: 200 as const, body: { ok: true } })
      ),
    Error,
    "requireAuth"
  );
});
