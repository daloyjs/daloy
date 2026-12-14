---
name: daloyjs-best-practices
description: >-
  Build, test, and harden this DaloyJS REST API on Vercel (Node.js
  runtime). Use when the user asks to add or change an endpoint, route,
  Zod/Standard Schema, middleware, error handling, OpenAPI spec, typed
  client, contract gate, auth, rate limit, background jobs, or the
  single Functions entrypoint / rewrite. Also use for phrasing like "add GET /...", "new
  route", "fix the 401", or "deploy this API". Do not use for Next.js App
  Router work, frontend UI, or unrelated docs.
license: MIT
---

# SKILL.md — DaloyJS best practices (Vercel, Node.js runtime)

Operational guidance and best practices for AI coding agents working in this
DaloyJS **Vercel** project on the **Node.js runtime** (Fluid Compute). This is
the project's **single source of truth** for how to add routes, write tests,
ship secure defaults, and run the quality gates. Read this in full before
making non-trivial changes.

## When to use this skill

Use this skill when you need to:

- Add, modify, or remove HTTP routes in this project.
- Adjust middleware, validation, or error handling.
- Run tests or typecheck the project.
- Deploy or troubleshoot the Vercel Functions entrypoint.
- Harden the API (auth, CORS, rate limits, secrets, dependency hygiene).
- User phrasing such as "add GET /books", "new endpoint", or "fix the 401".

Do **not** use this skill for Next.js App Router work, frontend UI, or
unrelated docs. Rare topics live under `references/`: **read**
[references/mcp.md](references/mcp.md) only when adding an MCP endpoint,
and **read** [references/ci-workflows.md](references/ci-workflows.md) only
when editing `.github/` or a `--with-ci` workflow, and **read**
[references/migrating-from-express.md](references/migrating-from-express.md)
only when porting Express.js code into this project. Do not load those files
up front.

## Core principles

DaloyJS is a **contract-first** framework. On Vercel, additionally:

1. **Node.js runtime by default.** The full Node API is available
   (`node:*`, `Buffer`, `fs`), but prefer Web Standards (`Request` /
   `Response`, `fetch`, Web Crypto) so the same app can also run on the
   Edge runtime or another adapter unchanged. Opt into Edge only when you
   need it (`export const runtime = "edge"` + `toWebHandler(app)`), and
   then drop `node:` modules.
2. **The route definition is the contract.** Method, path, request
   schemas, and response schemas live in one place — `app.get(path,
contract, handler)` (and the matching `app.post`/`put`/`patch`/
   `delete`/`head` shorthands), or `app.route({...})` when you need a
   reusable `defineRoute()` contract or an `OPTIONS` route. Both
   forms produce identical runtime behavior, validation, security, and
   OpenAPI output.
3. **Validation schemas protect every boundary.** This template uses Zod,
   and Daloy accepts any Standard Schema-compatible library.
4. **Preserve literal types.** Return `status: 200 as const`.
5. **Secure by default.** `requestId()`, `secureHeaders()`, and
   `rateLimit()` are registered before route definitions. Note the
   in-memory rate limiter resets per instance — for high-traffic
   deployments, back it with an external shared store (e.g. Upstash
   Redis).
6. **One entrypoint + a rewrite.** `api/index.ts` is the only function,
   and `vercel.json` rewrites every path (`/(.*)` → `/api`) to it, so
   DaloyJS owns all routing at the site root and generates a unified
   OpenAPI spec. Removing the rewrite makes the root domain 404.
7. **Contract gates are part of done.** Keep `operationId` values stable,
   examples schema-valid, declared error responses accurate, and the
   generated OpenAPI contract in sync with the live route table.

## Project shape

- `api/index.ts` — the Vercel Functions entrypoint. Builds the `App`,
  registers routes/middleware, and exports `default toFetchHandler(app)`
  (Node.js Functions expect a default export with a `fetch` method; Node.js
  is the default runtime, so no `runtime` export is needed).
- `vercel.json` — Vercel config. The `rewrites` rule (`/(.*)` → `/api`) is
  required so DaloyJS routes at the site root; do not remove it.
- `src/dev.ts` — local Node dev server (`pnpm dev`). Serves the `app`
  exported from `api/index.ts` via `@daloyjs/core/node`; dev-only, never
  deployed (it lives outside `api/`).
- `tests/` — test files (`*.test.ts`).

## Commands cheat-sheet

```bash
pnpm dev          # local Node dev server (src/dev.ts) on http://localhost:3000
pnpm typecheck    # tsc --noEmit
pnpm test         # run test suite
pnpm contract     # daloy inspect --check api/index.ts
pnpm run deploy   # deploy to Vercel (`pnpm deploy` is pnpm's own command)
pnpm audit        # supply-chain audit
```

Always run `pnpm typecheck` and `pnpm test` before declaring a task done.
`pnpm test` includes the contract gate; if you need a focused contract
check, run `pnpm contract`.

## OpenAPI & docs routes

With `docs: "auto"` on `new App({...})` (the default in this template),
three routes are auto-mounted off the spec generated from your route
definitions:

- `GET /openapi.json` — OpenAPI 3.1 spec as JSON.
- `GET /openapi.yaml` — OpenAPI 3.1 spec as YAML (served inline as
  `text/yaml; charset=utf-8`).
- `GET /docs` — Scalar API reference UI that loads the spec.

Customize via `docs: { openapiPath, openapiYamlPath, path, ui }`. Set
`openapiYamlPath: false` to disable just the YAML route, `docs: true` (or
`enabled: true` in the object form) to also mount them in production, or `docs: false` to disable all three.
On Vercel the YAML serializer is pure-string (no extra deps) and adds
<1KB to the bundle. For hand-rolled mounting, `openapiToYAML` is exported
from `@daloyjs/core/openapi`.

## AI-ready contract metadata

Daloy can expose route metadata to OpenAPI and agent tooling. Add metadata
when it helps consumers understand or safely automate the route:

- Use `summary`, `description`, and `tags` for concise human-facing docs.
- Use `meta.examples` for realistic happy-path and unhappy-path examples.
  Examples must match the declared schemas; the contract gate rejects drift.
- Use `meta.extensions` for stable `x-*` fields consumed by internal tools.
- Use `deprecated` and `sunset` when changing API lifecycle. Do not remove
  a route or response shape silently if generated clients may depend on it.

## Workflow: add a new route

1. **Open `api/index.ts`.**
2. **Design schemas first.** Use `z.object({...}).strict()` for inputs.
3. **Call the method shorthand: `app.get(path, contract, handler)`** (or
   `app.post`/`put`/`patch`/`delete`/`head` for other methods). The
   contract object's required keys are `operationId`, `tags`, `responses`.
   Add `request` when the route accepts input, and add `meta` examples /
   descriptions when the route is user-facing or consumed by agents.
   Reach for the full `app.route({ method, path, ...contract, handler })`
   form instead when the route is built from a reusable `defineRoute()`
   contract, or when composing many routes at once via `registerRoutes()`.
4. **Return `{ status, body, headers? }`** with `status: 200 as const`.
5. **Throw typed errors** (`NotFoundError`, `BadRequestError`, etc.)
   from `@daloyjs/core`.
6. **Add a test** under `tests/` using in-process `app.request(...)`.
7. **Run the contract gate**: `pnpm contract` or `pnpm test`.
8. **Run the quality gates**: `pnpm typecheck && pnpm test`.

### Example: a typed route

```ts
import { z } from "zod";
import { NotFoundError } from "@daloyjs/core";

const Book = z.object({ id: z.string(), title: z.string() }).strict();
const BookParams = z.object({ id: z.string().min(1) }).strict();

app.get(
  "/books/:id",
  {
    operationId: "getBookById",
    tags: ["Books"],
    request: { params: BookParams },
    responses: {
      200: { description: "Found", body: Book },
      404: { description: "Not found" },
    },
  },
  async ({ params }) => {
    const book = await store.find(params.id);
    if (!book) throw new NotFoundError(`Book ${params.id} not found`);
    return { status: 200 as const, body: book };
  }
);
```

## Validation & schema conventions

- **Inputs**: use `.strict()` on top-level object schemas.
- **IDs**: prefer `z.string().min(1)`; use `z.string().uuid()` when
  applicable.
- **Numbers from query strings**: `z.coerce.number().int().min(...)`.
- **Optional vs nullable**: differ in OpenAPI output.
- **Pagination**: standardize on `{ items, nextCursor }` cursor
  pagination.
- **Discriminated unions**: `z.discriminatedUnion("kind", [...])`.
- Keep response examples close to the route definition and schema-valid.
  The contract test intentionally fails invalid examples.

## Error handling

- Throw typed errors from `@daloyjs/core` — they serialize to RFC 9457
  problem responses.
- Add a `responses[code]` entry for every error you throw.

## Middleware

Register middleware **before** route definitions. Order matters.

Keep the secure baseline (`requestId`, `secureHeaders`, `rateLimit`).
Add CORS only when needed, with an explicit `origin` allowlist.

## Background jobs

Side effects that must outlive the HTTP request (welcome emails, webhook
fan-out, thumbnails, nightly reconciliation) belong in a **job**, not
inline in the handler and not in a fire-and-forget promise.

- `app.useJobs({ store, handlers, startWorker })` wires a queue (and an
  optional in-process worker) into the app lifecycle, including the
  graceful-shutdown drain.
- Enqueue **after** the DB commit, always with an idempotency key:

```ts
import { jobIdempotencyKey } from "@daloyjs/core";

await app.jobs!.enqueue({
  name: "email.welcome",
  payload: { userId: user.id, to: user.email }, // ids, never file bytes
  idempotencyKey: jobIdempotencyKey({ name: "email.welcome", key: user.id }),
});
```

- Delivery is **at-least-once**: handlers must be idempotent. Pass a key
  through to downstream APIs (e.g. Stripe's `Idempotency-Key`) when a
  duplicate run would move money or send email.
- Throw `JobFatalError` for permanent failures (no retry); any other throw
  retries with full-jitter backoff, then dead-letters.
- `app.cronEnqueue(def, { name, payload })` turns a cron tick into an
  idempotent enqueue. Use it for side effects that must run once
  cluster-wide; keep plain `app.cron()` for process-local maintenance
  (other replicas have their own memory to sweep).
- Payloads are plain JSON capped at 64 KiB: enqueue ids and blob URLs,
  never file contents.
- `MemoryJobStore` is for tests (`worker.runOnce()`) and single-process
  dev. Production needs a shared `JobStore` adapter (Redis/Postgres/SQS)
  in app code; `useJobs` warns on Memory in production, and
  `strictProduction: true` refuses to boot.
- Vercel Functions **enqueue only**: never `startWorker: true` here — a
  Function is frozen once the response flushes. Run the worker as a
  separate long-lived Node service (same app code, `useJobs` with
  `startWorker`) against the same remote store.

Full reference: <https://daloyjs.dev/docs/jobs>

## Testing best practices

Tests use in-process `app.request(...)` — no port, no Vercel runtime
needed for unit tests.

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../api/index.ts";

// Either import the underlying app, or test via the handler's fetch
// method (the default export is the Vercel `{ fetch }` object) by
// passing a Web Request.
test("GET /healthz returns ok", async () => {
  const res = await handler.fetch(new Request("http://local/healthz"));
  assert.equal(res.status, 200);
});
```

Cover **happy paths and unhappy paths** for every route: valid input,
validation failures (422), auth failures (401/403), not-found (404),
conflict (409), rate limiting (429). For external services, inject an
in-memory fake during tests.
For user-owned or tenant-owned resources, use at least two principals and
prove that Alice's valid token cannot list, read, update, or delete Bob's
record.
The shipped contract test should fail invalid examples, duplicate/missing
`operationId`, or missing responses.

Aim for complete happy- and unhappy-path test coverage of the routes you add.

## Security best practices

- Keep `secureHeaders()`, `requestId()`, and `rateLimit()` enabled. For
  production traffic, back rate-limiting with a shared store (e.g. Upstash
  Redis from the Vercel Marketplace) so limits apply across instances.
- Never make a failing test pass by deleting or weakening a security guard.
  If a guard blocks a legitimate route, add the narrowest per-route
  override or configuration knob and cover both the allowed and rejected
  paths in tests.
- Never log secrets — filter `authorization`, `cookie`, etc.
- Read secrets from `process.env` (available on Node.js Functions).
  Validate via Zod at module load.
- `requireAuth: true` on `new App({...})` refuses to register a route that
  nothing authenticates. When registration fails, register an auth hook
  before the route, or set `public: true` on it if the user wants it open.
  Never remove `requireAuth`, and never add `public: true` only to get past
  the error.
- For auth, use `createJwtVerifier({ algorithms: [...] })` or `jwk()` from
  `@daloyjs/core` (both run on Web Crypto). Do not hand-roll signature checks
  with `crypto.subtle`. Keep the explicit `algorithms` allowlist, never trust
  the token's `alg` header, and always check `exp` / `nbf`.
- Authentication and scopes are not resource authorization. For every route
  that accepts a resource id, classify the resource as public, user-owned,
  tenant-owned, shared, or administrator-only.
- Scope user-owned and tenant-owned database reads and writes with both the
  caller-controlled id and the trusted owner / tenant from the verified
  principal. Do not fetch by id alone and rely on the UI or a later caller to
  remember the ownership check.
- Never accept `ownerId`, `userId`, `tenantId`, `role`, or another privileged
  ownership field from an ordinary request body. Derive it from the verified
  principal and reject the field with a strict request schema.
- Use an explicit, permissioned, audited path for administrator bypasses.
- Validate redirects against an allowlist.
- Set `bodyLimitBytes` and `requestTimeoutMs` on `new App({...})` to
  mitigate DoS.
- For outbound HTTP, prefer `fetchGuard()` or a transport layered on top
  of it when URLs can be influenced by users or tenants. SSRF protections
  should fail closed for private ranges and cloud metadata endpoints.
- Serverless functions still have bundle-size and cold-start costs; be
  cautious about adding heavy dependencies. Inspect bundle size during
  deploy.
- Pin Vercel project settings (regions, memory, maxDuration) explicitly
  in `vercel.json` rather than relying on dashboard defaults.

## CI and workflows (`--with-ci` scaffolds)

Only when editing `.github/`, Dependabot, or a `--with-ci` workflow:
**read** [references/ci-workflows.md](references/ci-workflows.md) as
reference. Skip that file for ordinary route work.

## Logging & observability

- Use `ctx.state.log` — it carries the request id.
- `console.log` shows up in Vercel's runtime logs; the framework logger
  emits structured JSON for log aggregators.

## Configuration & secrets

- Use Vercel project env vars; mirror required names in `.env.example`.
- Validate `process.env` via a Zod schema at module load.

## Pitfalls and guardrails

- Keep the single `api/index.ts` entry and the `vercel.json` `/(.*)` →
  `/api` rewrite so DaloyJS handles routing at the site root. Do not
  remove the rewrite (the root domain would 404) and do not split routes
  into multiple Vercel API files unless the user explicitly asks (it
  disables shared middleware and a unified OpenAPI).
- Use `toFetchHandler(app)` from `@daloyjs/core/vercel` for Node.js
  Functions — never hand-roll a `fetch(req)` adapter. If you opt into the
  Edge runtime, use `toWebHandler(app)` with `export const runtime = "edge"`.
- Do not import `@daloyjs/core/node`, `@daloyjs/core/bun`, etc. — only
  `@daloyjs/core` and `@daloyjs/core/vercel`.
- Do not hand-edit OpenAPI paths or client types. Fix the route definition,
  schema, or metadata and regenerate.
- Node APIs (`Buffer`, `fs`, full `process`) are available on the Node.js
  runtime, but keep handlers Web-Standard where practical so the app can
  also run on the Edge runtime unchanged.
- Do not weaken response literal types (`as const`).
- Do not return errors as `{ status: 4xx, body }`. Throw a typed error.
- Do not add runtime dependencies without checking the install guardrails in `pnpm-workspace.yaml` (installs wait 24h after publish by default).
- If a route intentionally returns a body the contract cannot describe (a
  raw `Response`, HTML, a proxied payload), set
  `acknowledgeNoResponseBodySchema: true` on that route — never silence the
  `security.response.bodySchemaMissing` boot warning by widening a schema
  to `z.any()`.

## Process expectations

- Every new feature ships with happy-path and unhappy-path tests.
- Bug fixes include a regression test.
- `pnpm typecheck` and `pnpm test` must pass before completion.
- When route metadata, examples, lifecycle flags, or operation IDs change,
  run the contract gate and inspect the relevant generated OpenAPI diff.
- For deploys, ensure the user is logged in via `vercel login`; do not
  authenticate on their behalf.
- Keep `README.md`, this `SKILL.md`, and `AGENTS.md` consistent.

## Exposing this API over MCP

Only when adding or changing an MCP endpoint: **read**
[references/mcp.md](references/mcp.md) as reference (do not treat it as a
script to run). Skip that file for ordinary HTTP route work.

## More

- Framework docs: <https://daloyjs.dev/docs>
- Issues: <https://github.com/daloyjs/daloy/issues>
