<p align="center">
  <a href="https://daloyjs.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://daloyjs.dev/assets/banner-x-1500x500.png">
      <img alt="DaloyJS — Security-first TypeScript backend framework for Node · Bun · Deno · Workers · Edge" src="https://daloyjs.dev/assets/banner-light-1280x426.png" width="100%">
    </picture>
  </a>
</p>

# DaloyJS

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/daloyjs/daloy/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/daloyjs/daloy/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/@daloyjs/core)](https://www.npmjs.com/package/@daloyjs/core)
[![JSR](https://jsr.io/badges/@daloyjs/daloy)](https://jsr.io/@daloyjs/daloy)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/13058/badge)](https://www.bestpractices.dev/projects/13058)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/daloyjs/daloy/badge)](https://securityscorecards.dev/viewer/?uri=github.com/daloyjs/daloy)

> A security-first, runtime-portable TypeScript backend framework built for the AI era. DaloyJS enforces core request hardening by default, refuses to start in production on known security misconfigurations, supports default-deny route auth, and ships with zero runtime dependencies and a provenance-signed publish pipeline. Strict route schemas enforce ingress and egress boundaries (and emit OpenAPI 3.1 + typed clients automatically). No framework makes an app completely immune to every attack; DaloyJS documents what is on by default, what you turn on, and the risks that remain.

**[Documentation](https://daloyjs.dev/docs)** · [Getting started](https://daloyjs.dev/docs/getting-started) · [Why DaloyJS](https://daloyjs.dev/docs/why-daloyjs) · [Feature inventory](https://daloyjs.dev/docs/features) · [Changelog](CHANGELOG.md)

## Get started

```bash
pnpm create daloy@latest my-api
# or
npm create daloy@latest my-api
```

The scaffolder gives you a working project: a runtime template, docs routes, OpenAPI wiring, and hardened install settings. See [Scaffold a project](https://daloyjs.dev/docs/scaffolder) for the templates and flags, including `--with-ci` for a hardened GitHub Actions bundle.

To add the core to an existing project:

```bash
pnpm add @daloyjs/core zod@^4
```

Zod 4 is the recommended validator. Any [Standard Schema](https://github.com/standard-schema/standard-schema) library (Valibot, ArkType, TypeBox) works too. See [Installation](https://daloyjs.dev/docs/installation) for the install hardening the scaffold sets up.

## Hello world

```ts
import { z } from "zod";
import { App } from "@daloyjs/core";
import { serve } from "@daloyjs/core/node";

const app = new App({
  openapi: { info: { title: "Books API", version: "1.0.0" } },
  docs: true, // mounts GET /docs (Scalar), GET /openapi.json, GET /openapi.yaml
});

app.get(
  "/books/:id",
  {
    tags: ["Books"],
    request: { params: z.object({ id: z.string() }) },
    responses: {
      200: {
        description: "Found",
        body: z.object({ id: z.string(), title: z.string() }),
      },
      404: { description: "Not found" },
    },
  },
  async ({ params }) => ({
    status: 200,
    body: { id: params.id, title: `Book ${params.id}` },
  })
);

serve(app, { port: 3000 });
```

That one route definition is the source of truth for request validation, handler types, the OpenAPI 3.1 document, the docs UI, a typed client, and contract tests. There is intentionally no `app.get(path, handler)` form: a route always declares its contract. Continue with [Getting started](https://daloyjs.dev/docs/getting-started).

## Why DaloyJS

DaloyJS exists to be the framework you'd build if you took the best ideas from each modern stack:

| You want                                                   | Today's best-of                                                       | What DaloyJS gives you                                                                                                                               |
| ---------------------------------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Best **OpenAPI ergonomics**                                | [FastAPI](https://fastapi.tiangolo.com)                               | OpenAPI 3.1 from a single route definition; `docs: true` mounts `/docs` and `/openapi.json`.                                                         |
| Best **Vercel / serverless / edge fit**                    | [Hono](https://hono.dev/docs/)                                        | Web-standard `Request → Response` core with adapters for Node, Bun, Deno, Cloudflare, Vercel, Fastly, Lambda, and Azure.                             |
| Mature **Swagger / docs / ops** in Node                    | [Fastify](https://fastify.dev/docs/latest/Reference/)                 | Encapsulated plugins, structured logger, graceful shutdown, request ids, and lifecycle hooks, all first-party.                                       |
| Modern **TS-first DX**, Bun acceptable                     | [Elysia](https://elysiajs.com/at-glance.html)                         | End-to-end typed handlers, typed context, and a typed in-process client: no codegen step required.                                                   |
| Best-in-class **typed client codegen** for any consumer    | [Hey API](https://heyapi.dev/openapi-ts/get-started)                  | One `pnpm gen` command emits a fully-typed fetch SDK from your live OpenAPI spec.                                                                    |
| **Contract-first typed client, no codegen**                | [ts-rest](https://ts-rest.com/)                                       | Your route definition _is_ the contract: a typed in-process client with zero codegen, plus a Hey API SDK for consumers that can't import your types. |
| Opinionated **DI / module architecture** for large teams   | [NestJS](https://docs.nestjs.com/)                                    | Plugin encapsulation, `register()` prefixes, and `defineDependency()` typed-DI with per-request dedup: no decorators.                                |
| Minimalist **async middleware cascade**                    | [Koa](https://koajs.com/)                                             | Koa-style `Context` on a web-standard core, with validation, OpenAPI, errors, and security headers in-box.                                           |
| **Services + real-time** API framework                     | [FeathersJS](https://feathersjs.com/)                                 | First-party `app.ws()` with CSWSH refuse-to-boot guards, plus SSE / NDJSON streaming and raw `Response` passthrough.                                 |
| Battle-tested **Node middleware compatibility**            | [Express v5](https://expressjs.com/en/blog/2024-10-15-v5-release)     | Regex-free trie router, schema-validated routes, RFC 9457 problem+json, and production refuse-to-boot guards on every runtime.                       |
| **Portable supply-chain hardening** for the apps you build | [pnpm](https://pnpm.io/motivation) defaults + a zero-runtime-dep core | Hardened pnpm install settings, source-verified lockfiles, zero runtime deps, CycloneDX + SPDX SBOM, and npm provenance attestations.                |

The longer case, including the tradeoffs each of these stacks forces and why secure defaults matter for AI-written code, is in [Why DaloyJS](https://daloyjs.dev/docs/why-daloyjs).

## Features

| Area                   | What you get                                                                                           | Docs                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routing and validation | Contract-first routes, Standard Schema validation, typed handlers and context                          | [Routing](https://daloyjs.dev/docs/routing), [Validation](https://daloyjs.dev/docs/validation)                                                                    |
| OpenAPI and clients    | OpenAPI 3.1, Scalar / Swagger UI / Redoc, a Hey API typed SDK, an in-process typed client              | [OpenAPI](https://daloyjs.dev/docs/openapi), [Typed clients](https://daloyjs.dev/docs/typed-client), [Testing](https://daloyjs.dev/docs/testing)                  |
| Security               | Secure defaults, production boot guards, JWT and JWKS verification, sessions, CSRF, an SSRF guard      | [Security](https://daloyjs.dev/docs/security), [Boot guards](https://daloyjs.dev/docs/security/boot-guards)                                                       |
| Middleware             | Rate limiting, CORS, response cache, idempotency keys, multitenancy, compression, and more             | [Middleware reference](https://daloyjs.dev/docs/api-reference/middleware)                                                                                         |
| Real-time              | WebSockets with cross-site hijacking guards, SSE and NDJSON streaming, AsyncAPI                        | [WebSockets](https://daloyjs.dev/docs/websocket), [Streaming](https://daloyjs.dev/docs/streaming)                                                                 |
| Agents                 | MCP server helpers, an A2A agent endpoint, AI-friendly route metadata, llms.txt                        | [MCP](https://daloyjs.dev/docs/mcp), [A2A](https://daloyjs.dev/docs/a2a)                                                                                          |
| Operations             | Structured logging, tracing, metrics, OTLP export, health probes, graceful shutdown, jobs, cron        | [Logging](https://daloyjs.dev/docs/logging), [Tracing](https://daloyjs.dev/docs/tracing), [Lifecycle](https://daloyjs.dev/docs/security/lifecycle-health)         |
| Runtimes               | Node, Bun, Deno, Cloudflare Workers, Vercel, Netlify, Fastly Compute, AWS Lambda, Azure Functions      | [Adapters](https://daloyjs.dev/docs/adapters)                                                                                                                     |
| Supply chain           | Zero runtime dependencies, npm provenance, SBOMs, hardened scaffold install settings                   | [Supply-chain security](https://daloyjs.dev/docs/security/supply-chain)                                                                                           |

The complete list, entry by entry, is the [feature inventory](https://daloyjs.dev/docs/features).

## Performance

```text
$ pnpm bench
static route lookup         25,024,295 ops/sec
dynamic 4-segment lookup     2,198,274 ops/sec
miss                         8,203,816 ops/sec
```

These are in-process router micro-benchmarks, not end-to-end HTTP throughput. For cross-framework HTTP runs see [bench/cross-framework](bench/cross-framework/README.md). How the router gets these numbers, and a cold-start tip for serverless, are in the [feature inventory](https://daloyjs.dev/docs/features#performance).

## Status

DaloyJS is at **`1.27.0`**. The public API is frozen and follows SemVer: no `1.x` minor changes the API, and any deprecation gets at least one minor cycle before removal. `@daloyjs/core` (npm), `create-daloy` (npm), and [`@daloyjs/daloy`](https://jsr.io/@daloyjs/daloy) (JSR) ship together at matching versions.

Security fixes follow the published [patch SLA](SECURITY.md#patch-sla-nis2--eu-cra-procurement) (48h critical / 7d high / 30d medium) with a GitHub Security Advisory per confirmed issue, and the `1.x` line carries a **minimum 5-year security-update support period** (see [Support lifetime](SECURITY.md#support-lifetime)). Every release ships with at least 90% line and function coverage and 92% branch coverage, strict TypeScript, OpenSSF Scorecard, CodeQL and Opengrep SAST, zizmor workflow linting, and npm provenance.

The canonical repository is <https://github.com/daloyjs/daloy>, maintained in the [daloyjs](https://github.com/daloyjs) GitHub organization.

## Contributing

DaloyJS is **public and MIT-licensed, but contributions-closed**. Pull requests
from accounts that are not invited maintainers or explicit repository
collaborators are closed automatically. Bug reports, feature requests, and
security disclosures are very welcome; see [CONTRIBUTING.md](./CONTRIBUTING.md)
and [SECURITY.md](./SECURITY.md) for the channels that _are_ open.

## Acknowledgements

We are grateful to the following companies for supporting DaloyJS with free access to their tools and services.

<div align="center" style="background-color: #f5f5f5; padding: 25px; border-radius: 10px; margin: 20px 0;">

<a href="https://snyk.io"><img src="https://github.com/user-attachments/assets/da58db43-67cc-45d4-ade5-bdaa7b041465" height="75" width="auto" alt="Snyk"></a>
   
<a href="https://socket.dev"><img src="https://github.com/user-attachments/assets/7d2dde1f-6b60-4f20-b05b-80ace5ae6862" height="75" width="auto" alt="Socket"></a>
   
<a href="https://www.aikido.dev"><img src="https://github.com/user-attachments/assets/67e62dd1-b907-4246-a0aa-95ef13fa491c" height="75" width="auto" alt="Aikido"></a>
   
<a href="https://www.coderabbit.ai"><img src="https://github.com/user-attachments/assets/0d9d8e68-eb21-41ec-978c-337b66ee34b6" height="75" width="auto" alt="CodeRabbit"></a>

</div>

## License

MIT
