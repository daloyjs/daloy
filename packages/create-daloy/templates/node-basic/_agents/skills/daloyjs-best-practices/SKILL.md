---
name: daloyjs-best-practices
description: >-
  Build, test, and harden this DaloyJS REST API on Node.js. Use when the
  user asks to add or change an endpoint, route, Zod/Standard Schema,
  middleware, error handling, OpenAPI spec, typed Hey API client, contract
  gate, auth, rate limit, background jobs, or security default. Also use
  for phrasing like
  "add GET /...", "new route", "regenerate the client", or "fix the 401".
  Do not use for frontend UI, infra-only work, or unrelated docs.
license: MIT
---

# SKILL.md — DaloyJS best practices (Node)

Operational guidance and best practices for AI coding agents working in this
DaloyJS Node.js project. This is the project's **single source of truth** for
how to add routes, write tests, ship secure defaults, and run the quality
gates. Read this in full before making non-trivial changes.

## When to use this skill

Use this skill when you need to:

- Add, modify, or remove HTTP routes in this project.
- Regenerate the OpenAPI spec or the typed Hey API SDK in `generated/`.
- Wire up new middleware, validation, or error handling.
- Add or update tests, run typecheck, or build the project.
- Harden the API (auth, CORS, rate limits, secrets, dependency hygiene).
- User phrasing such as "add GET /books", "new endpoint", "regenerate the
  client", or "fix the 401".

Do **not** use this skill for frontend UI, infra-only work, or unrelated
docs. Rare topics live under `references/`: **read**
[references/mcp.md](references/mcp.md) only when adding an MCP endpoint,
and **read** [references/ci-workflows.md](references/ci-workflows.md) only
when editing `.github/` or a `--with-ci` workflow, and **read**
[references/migrating-from-express.md](references/migrating-from-express.md)
only when porting Express.js code into this project. Do not load those files
up front.

## Core principles

DaloyJS is a **contract-first** framework. Internalize these rules — every
recommendation below follows from them:

1. **The route definition is the contract.** Method, path, request schemas,
   and response schemas live in one place — `app.get(path, contract, handler)`
   (and the matching `app.post`/`put`/`patch`/`delete`/`head` shorthands), or
   `app.route({...})` when you need a reusable `defineRoute()` contract or an
   `OPTIONS` route. Both forms produce identical runtime behavior,
   validation, security, and OpenAPI output. The OpenAPI spec, the typed
   client, and the runtime validation are all derived from the route
   definition. Never duplicate that information by hand-writing fetch calls,
   types, or `openapi.json` entries.
2. **Validation schemas protect every boundary.** This template uses Zod,
   and Daloy accepts any Standard Schema-compatible library. Body, params,
   query, and headers go through the declared schema. If a field is not in
   the schema, it is not part of the contract.
3. **Preserve literal types.** Return `status: 200 as const` and use
   `z.literal(...)` / `as const` on discriminator fields. The typed client
   needs narrow types to do useful response narrowing.
4. **`buildApp()` is pure.** Construction never opens sockets or reads
   stateful resources. The HTTP listener lives in a separate file. This
   lets codegen, tests, and tooling import `buildApp()` without side
   effects.
5. **Secure by default.** `requestId()`, `secureHeaders()`, and
   `rateLimit()` are registered before route definitions. Do not remove
   them unless the user explicitly asks.
6. **Contract gates are part of done.** Keep `operationId` values stable,
   examples schema-valid, declared error responses accurate, and generated
   OpenAPI / client artifacts in sync with the live route table.

## Project shape

- `src/build-app.ts` — exports `buildApp()`. All routes and middleware are
  registered here. **Pure function, no side effects.**
- `src/index.ts` — calls `buildApp()` and starts the Node HTTP listener via
  `@daloyjs/core/node`. This is the only file allowed to open a port.
- `scripts/dump-openapi.ts` — imports `buildApp()` and writes
  `generated/openapi.json`. Imports nothing that boots a server.
- `openapi-ts.config.ts` — Hey API config; reads `generated/openapi.json`
  and writes `generated/client/`.
- `tests/` — Node test runner files (`*.test.ts`).
- `generated/` — **machine-written**. Never edit by hand; rerun `pnpm gen`.

## Commands cheat-sheet

```bash
pnpm dev          # watch-mode dev server on http://localhost:3000
pnpm typecheck    # tsc --noEmit
pnpm test         # Node built-in test runner
pnpm gen          # gen:openapi + gen:client
pnpm gen:openapi  # write generated/openapi.json
pnpm gen:client   # write generated/client/
pnpm contract     # daloy inspect --check src/build-app.ts
pnpm build        # emit dist/
pnpm audit        # supply-chain audit
pnpm hooks:install  # enable the optional pre-push contract gate
```

Always run `pnpm typecheck` and `pnpm test` before declaring a task done.
`pnpm test` includes the contract gate; if you need a focused contract
check, run `pnpm contract`. If a change touches route shapes, also run
`pnpm gen` so the OpenAPI spec and client stay in sync.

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

For hand-rolled mounting (when `docs: false`), the YAML serializer is
exported from the openapi subpath:

```ts
import { generateOpenAPI, openapiToYAML } from "@daloyjs/core/openapi";
```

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

Follow these steps in order. Skipping any of them is a common source of
bugs (drifted client SDK, missing test, broken codegen).

1. **Open `src/build-app.ts`.** Routes are registered on the `app`
   instance returned by `new App({...})`.
2. **Design the schemas first.** Define request body / params / query /
   headers and a response body per status code. Reuse schemas — co-locate
   them in `src/build-app.ts` or extract a `src/schemas/*.ts` module if
   they grow. Prefer `z.object({...}).strict()` for inputs so unknown
   keys are rejected at the boundary.
3. **Call the method shorthand: `app.get(path, contract, handler)`** (or
   `app.post`/`put`/`patch`/`delete`/`head` for other methods). The contract
   object's required keys are `operationId`, `tags`, `responses`. Add
   `request` when the route accepts input, and add `meta` examples /
   descriptions when the route is user-facing or consumed by agents. Reach
   for the full `app.route({ method, path, ...contract, handler })` form
   instead when the route is built from a reusable `defineRoute()` contract,
   or when composing many routes at once via `registerRoutes()`.
4. **Return `{ status, body, headers? }` from the handler.** Always use
   `status: 200 as const` (or whatever code) so the typed client can
   narrow. For literal discriminators in `body`, use `as const` or
   `z.literal(...)` in the schema.
5. **Throw typed errors, do not return raw error responses.** Use
   `NotFoundError`, `BadRequestError`, `UnauthorizedError`,
   `ForbiddenError`, `ConflictError`, etc. from `@daloyjs/core`. The
   framework maps them to RFC 9457 problem responses.
6. **Add a test in `tests/<route>.test.ts`.** Use `app.request(...)` for
   in-process tests — no port needed (see "Testing best practices").
7. **Run the contract gate.** Run `pnpm contract` or `pnpm test` before
   trusting the OpenAPI output.
8. **Regenerate the contract artifacts.** Run `pnpm gen`. Inspect
   `generated/openapi.json` to confirm the operation shows up with the
   expected schemas and status codes.
9. **Run the quality gates.** `pnpm typecheck && pnpm test`.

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

- **Inputs**: use `.strict()` on top-level object schemas to reject unknown
  keys at the API boundary. This blocks mass-assignment-style attacks and
  catches typos in clients early.
- **IDs**: prefer `z.string().min(1)` over `z.string()`. Use
  `z.string().uuid()` / `z.string().regex(...)` when the shape is known.
- **Numbers from query strings**: use `z.coerce.number().int().min(...)`
  because query params arrive as strings.
- **Optional vs nullable**: `.optional()` for "may be absent",
  `.nullable()` for "explicitly null". They are not interchangeable in
  OpenAPI.
- **Pagination**: standardize on `{ items, nextCursor }` cursor pagination
  unless the user asks otherwise. Offset pagination invites large skips.
- **Discriminated unions** (e.g. for response variants): use
  `z.discriminatedUnion("kind", [...])` and tag each branch with
  `z.literal("...")` so codegen produces a narrow TypeScript union.
- Keep response examples close to the route definition and schema-valid.
  The contract test intentionally fails invalid examples.
- **Never** call `JSON.parse` or `req.body` directly in a handler. Let the
  framework validate via the schema and read the typed object passed to
  the handler.

## Error handling

- Throw typed errors from `@daloyjs/core` — they carry status codes and
  serialize to RFC 9457 problem responses (`application/problem+json`).
- Add a `responses[code]` entry for every error you throw, so the OpenAPI
  spec and the typed client know it can happen.
- Do not swallow errors in handlers. If you need to log and rethrow, use
  `ctx.state.log.error({ err }, "context")` and rethrow.
- For unexpected errors, let them bubble. The framework's error middleware
  will convert them into a generic 500 problem response and log them with
  the request ID for correlation.

## Middleware

Register middleware **before** route definitions inside `buildApp()`.
Order matters — earlier middleware wraps later middleware and routes.

Keep these as the secure baseline:

```ts
app.use(requestId()); // x-request-id for log correlation
app.use(secureHeaders()); // strict security headers
app.use(rateLimit({ windowMs: 60_000, max: 120 }));
```

Add CORS only when the API is consumed by browsers from a different
origin, and always pin `origin` to an allowlist — never `*` for an API
that accepts credentials.

Custom middleware should be small, well-typed, and call `await next()`
exactly once. Wrap it in `try { await next() } finally { ... }` if it
needs to run code after the handler.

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
- `startWorker: true` in the same process is fine for small deployments;
  split a dedicated worker process (same app, `useJobs` with
  `startWorker`, no public ingress) as you grow.

Full reference: <https://daloyjs.dev/docs/jobs>

## Testing best practices

Tests live under `tests/` and run with `node --test` (Node's built-in
runner; Node.js strips TypeScript types natively). Use **in-process**
requests through `app.request()` —
no HTTP server, no port flakiness, no teardown.

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/build-app.ts";

test("GET /healthz returns ok", async () => {
  const app = buildApp();
  const res = await app.request("/healthz");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; uptime: number };
  assert.equal(body.ok, true);
  assert.ok(typeof body.uptime === "number");
});
```

Cover both **happy paths** and **unhappy paths** for every route:

- Happy path: valid input → expected `status` and `body`.
- Validation failure: missing/invalid fields → `422` with problem details.
- Auth failure (when applicable): unauthenticated → `401`; wrong scope →
  `403`.
- Resource authorization (when a route accepts an id): Alice can access
  Alice's record, but the same valid Alice token receives `404` for Bob's
  record. Cover reads, lists, updates, and deletes where applicable.
- Not found: unknown id → `404`.
- Conflict: duplicate create → `409`.
- Rate limit: hammer the route → `429` after the configured threshold.
- Contract failure: invalid examples, duplicate/missing `operationId`, or
  missing responses should fail through the shipped contract test.

For routes that touch external services, write a thin in-memory fake
inside the test and inject it via the factory pattern (`buildApp({ store })`).
Do not mock global `fetch` unless there is no alternative.

Aim for complete happy- and unhappy-path test coverage of the routes you add. If a
branch is impractical to test (e.g. defensive `never` arms), refactor it
out rather than adding ignore comments — agent coverage tools may not
honor them.

## Security best practices

- Keep `secureHeaders()`, `requestId()`, and `rateLimit()` enabled. They
  ship the OWASP-recommended baseline.
- Never make a failing test pass by deleting or weakening a security guard.
  If a guard blocks a legitimate route, add the narrowest per-route
  override or configuration knob and cover both the allowed and rejected
  paths in tests.
- Never log secrets. Filter `authorization`, `cookie`, and any header /
  body field that may contain tokens before logging.
- Read secrets from `process.env`, validated through a Zod schema at
  boot. Fail fast on missing config rather than at request time.
- `requireAuth: true` on `new App({...})` refuses to register a route that
  nothing authenticates. When registration fails, register an auth hook
  before the route, or set `public: true` on it if the user wants it open.
  Never remove `requireAuth`, and never add `public: true` only to get past
  the error.
- For auth, prefer a small JWT or session middleware over rolling your
  own. Verify signatures against an allowlist of keys, never trust the
  `alg` header from the token, and always check `exp` / `nbf`.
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
- Validate redirects against an allowlist. Open redirects are an OWASP
  Top-10 issue.
- Limit body sizes via `bodyLimitBytes` on `new App({...})` — large
  payloads are a cheap denial-of-service vector.
- Set `requestTimeoutMs` so slow clients cannot tie up workers.
- For database access, use parameterized queries / a query builder. Never
  interpolate user input into SQL strings.
- For outbound HTTP, prefer `fetchGuard()` or a transport layered on top
  of it when URLs can be influenced by users or tenants. SSRF protections
  should fail closed for private ranges and cloud metadata endpoints.
- Review `pnpm audit` output before releases. Avoid lowering the
  install cooldown without reason; new package versions can be malicious.

## CI and workflows (`--with-ci` scaffolds)

Only when editing `.github/`, Dependabot, or a `--with-ci` workflow:
**read** [references/ci-workflows.md](references/ci-workflows.md) as
reference. Skip that file for ordinary route work.

## Logging & observability

- The default logger emits structured JSON (it is silent under
  `NODE_ENV=test`). Use it via the handler context:
  `ctx.state.log.info({ userId }, "message")`.
- Always include the request id in log lines automatically emitted by
  the framework. When you add your own logs, the request id is on
  `ctx.state.requestId` and on the bound child logger (`ctx.state.log`).
- For tracing, the `otelTracing(opts)` middleware (from `@daloyjs/core`)
  emits OpenTelemetry-compatible spans. Enable it once the user wires up an
  exporter.

## Configuration & secrets

- Centralize config parsing in one module (e.g. `src/config.ts`) that
  validates `process.env` via a Zod schema and exports a typed `config`
  object.
- `.env.example` documents required variables; `.env` is gitignored.
- Treat config as immutable at runtime — read it once at startup.

## Pitfalls and guardrails

- Never import `@daloyjs/core/node` (or any adapter that boots a server)
  from `src/build-app.ts` or any script under `scripts/`. That would
  start an HTTP listener as a side effect of codegen.
- Do not edit files under `generated/` by hand — they are overwritten by
  `pnpm gen`.
- Do not hand-edit OpenAPI paths or client types. Fix the route definition,
  schema, or metadata and regenerate.
- Do not weaken response literal types (`as const`); the typed client
  depends on them.
- Do not return errors as `{ status: 4xx, body: {...} }`. Throw a typed
  error so the framework can format the problem response consistently.
- Do not add runtime dependencies without checking the install guardrails in `pnpm-workspace.yaml` (installs wait 24h after publish by default).
- Do not bypass safety checks like `--no-verify` on commit or
  `--ignore-scripts=false` on install without recording the reason in the PR.
- Avoid global mutable state in `buildApp()`. If you need shared state,
  pass it in as a parameter (`buildApp({ store })`).
- If a route intentionally returns a body the contract cannot describe (a
  raw `Response`, HTML, a proxied payload), set
  `acknowledgeNoResponseBodySchema: true` on that route — never silence the
  `security.response.bodySchemaMissing` boot warning by widening a schema
  to `z.any()`.

## Process expectations

- Every new feature must include happy-path **and** unhappy-path tests.
- Bug fixes include a regression test.
- Quality gates (`pnpm typecheck`, `pnpm test`) must pass before
  declaring the task complete.
- When route shapes change, also run `pnpm gen` and commit the updated
  `generated/openapi.json` + client.
- When route metadata, examples, lifecycle flags, or operation IDs change,
  run the contract gate and inspect the relevant generated OpenAPI diff.
- Keep `README.md`, this `SKILL.md`, and `AGENTS.md` consistent with the
  code. If you add a workflow, document it here.

## Exposing this API over MCP

Only when adding or changing an MCP endpoint: **read**
[references/mcp.md](references/mcp.md) as reference (do not treat it as a
script to run). Skip that file for ordinary HTTP route work.

## More

- Framework docs: <https://daloyjs.dev/docs>
- Issues: <https://github.com/daloyjs/daloy/issues>
