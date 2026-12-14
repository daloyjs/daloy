import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { buildApp } from "../src/build-app.ts";

describe("buildApp", () => {
  test("GET /healthz returns 200", async () => {
    const app = buildApp();
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; runtime: string };
    expect(body.ok).toBe(true);
    expect(body.runtime).toBe("bun");
  });

  // Unhappy path: an unregistered route is rejected with 404 (problem+json).
  test("unknown route returns 404", async () => {
    const app = buildApp();
    const res = await app.request("/__not_a_route__");
    expect(res.status).toBe(404);
  });

  // Unhappy path: `requireAuth: true` refuses, at registration, a route that
  // has no auth hook and is not marked `public: true`.
  test("a route nothing authenticates is refused", () => {
    const app = buildApp();
    expect(() =>
      app.get(
        "/__unprotected__",
        {
          operationId: "unprotected",
          responses: { 200: { description: "ok", body: z.object({ ok: z.boolean() }) } },
        },
        async () => ({ status: 200 as const, body: { ok: true } })
      )
    ).toThrow(/requireAuth/);
  });
});
