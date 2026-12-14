import { z } from "zod";
import { App, NotFoundError, rateLimit, requestId, secureHeaders } from "@daloyjs/core";
import { toFetchHandler } from "@daloyjs/core/cloudflare";

const app = new App({
  bodyLimitBytes: 256 * 1024,
  requestTimeoutMs: 5_000,
  // Deny by default: DaloyJS refuses to register a route that nothing
  // authenticates. Register an auth hook before the routes it covers
  // (`app.use(bearerAuth({ ... }))`), or mark a route that is meant to be
  // open with `public: true`. Do not remove this to make a route register.
  requireAuth: true,
  production: true,
  // Cloudflare Workers always run behind Cloudflare's edge, which appends the
  // real client IP as the right-most X-Forwarded-For entry. Declaring that
  // single trusted hop stops production from refusing the header with a 500,
  // and rateLimit() below follows it, so each client gets its own bucket
  // instead of every caller sharing one. Increase the hop count only if you
  // put an additional proxy in front of the Worker.
  behindProxy: { hops: 1 },
  // daloy-minimal:strip-start docs
  // `docs: "auto"` mounts GET /openapi.json, /openapi.yaml and /docs (Scalar
  // UI) only outside production. With `production: true` above they stay off,
  // so a deployed Worker does not publish its schema; set `docs: true` to
  // publish them (or while developing). The Scalar UI loads from a CDN, so
  // either way the bundle cost is negligible. Drop `docs` (and this `openapi`
  // block) for the smallest possible bundle.
  openapi: {
    info: { title: "My Daloy Cloudflare API", version: "0.0.1" },
  },
  docs: "auto",
  // daloy-minimal:strip-end docs
});

app.use(requestId());
app.use(secureHeaders());
// Keyed per client (via behindProxy above). The in-memory store resets per
// Worker isolate, so treat it as a per-isolate abuse brake, not a global quota. For high-traffic routes, attach
// Cloudflare's native rate-limit binding in addition to — not instead of —
// this baseline. Do not remove it to make a test pass; raise `max` per route.
app.use(rateLimit({ windowMs: 60_000, max: 120 }));

app.get(
  "/healthz",
  {
    operationId: "healthz",
    // Open on purpose: probes and load balancers call this without credentials.
    public: true,
    tags: ["Ops"],
    responses: {
      200: {
        description: "Service is healthy",
        body: z.object({ ok: z.literal(true), runtime: z.literal("cloudflare-worker") }),
      },
    },
  },
  async () => ({
    status: 200 as const,
    body: { ok: true as const, runtime: "cloudflare-worker" as const },
  })
);

// daloy-minimal:strip-start books
const Book = z.object({ id: z.string(), title: z.string() }).strict();
const books = new Map<string, z.infer<typeof Book>>([["1", { id: "1", title: "Noli Me Tangere" }]]);

app.get(
  "/books/:id",
  {
    operationId: "getBookById",
    // Open on purpose: sample read-only data. Drop this line once the route
    // sits behind an auth hook.
    public: true,
    tags: ["Books"],
    request: { params: z.object({ id: z.string().min(1) }).strict() },
    responses: {
      200: { description: "Found", body: Book },
      404: { description: "Not found" },
    },
  },
  async ({ params }) => {
    const book = books.get(params.id);
    if (!book) throw new NotFoundError(`Book ${params.id} not found`);
    return { status: 200 as const, body: book };
  }
);
// daloy-minimal:strip-end books

// Cloudflare invokes the default export's `fetch`. The `app` instance is also
// exported (a no-op for the Worker runtime) so `tests/contract.test.ts` can
// contract-check the route table in-process without booting the handler.
export { app };

export default toFetchHandler(app);
