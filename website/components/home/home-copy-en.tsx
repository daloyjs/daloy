import type { HomeCopy } from "./home-copy";

const HELLO_WORLD = `import { z } from "zod";
import { App, jwk, rateLimit, requireScopes } from "@daloyjs/core";
import { serve } from "@daloyjs/core/node";

// Already armed by new App(): secureHeaders(), 1 MiB bodyLimitBytes,
// 30s requestTimeoutMs, safeJsonParse, path-traversal guard,
// cross-origin write guard, and fail-closed 5xx redaction.
const app = new App({
  env: "production",
  requireAuth: true, // every route needs an auth hook or explicit \`public: true\`
});

app.use(rateLimit({ windowMs: 60_000, max: 120 }));
app.use(
  jwk({
    jwksUri: process.env.JWKS_URI!,
    issuer: process.env.JWT_ISSUER!,
    audience: "orders-api",
    algorithms: ["RS256"],
  }),
);

app.post(
  "/orders",
  {
    hooks: requireScopes(["orders:write"], { phase: "preBody" }),
    request: {
      body: z.object({ customerId: z.string(), amountCents: z.number().int().positive() }).strict(),
    },
    responses: {
      201: {
        description: "Created",
        body: z.object({ id: z.string(), customerId: z.string(), amountCents: z.number() }),
      },
    },
  },
  async ({ body }) => ({ status: 201, body: await createOrder(body) }),
);

// Production startup refuses weak secrets, wildcard CORS, missing CSRF,
// cache-before-rateLimit, or unauthenticated MCP/A2A endpoints.
serve(app, { port: 3000 });`;

const MCP_SERVER_SNIPPET = `import { App, bearerAuth, createMcpHandler, mcpRoutes } from "@daloyjs/core";

const mcp = createMcpHandler({
  serverInfo: { name: "inventory-mcp", version: "1.0.0" },
  tools: [/* your tools, with validated input schemas */],
});

const app = new App();
app.use(bearerAuth({ validate: checkToken })); // no auth hook: production refuses to boot
for (const route of mcpRoutes("/mcp", mcp)) {
  app.route(route); // your API is now an MCP server too
}`;

/** English landing-page copy (the source the translations follow). */
export const HOME_COPY_EN: HomeCopy = {
  locale: "en",
  links: {
    gettingStarted: "/docs/getting-started",
    docs: "/docs/security",
    installation: "/docs/installation",
    tutorial: "/docs/tutorials/bookstore",
    mcp: "/docs/mcp",
    openapi: "/docs/openapi",
    blog: "/blog",
  },
  hero: {
    title:
      "The Security-First TypeScript Backend Framework Built for the AI Era",
    subtitle:
      "AI coding agents write your routes in seconds, and attackers use frontier models to probe your servers at machine speed. DaloyJS enforces the security perimeter at the framework layer: core request hardening on by default, refuse-to-boot production guards, default-deny route auth, and zero runtime dependencies.",
    primaryCta: "Get started: Install Daloy",
    secondaryCta: "Explore security guards",
    factsLabel: "Project facts",
    facts: [
      "0 runtime dependencies",
      "Refuse-to-boot security guards",
      "Default-deny route auth",
      "3,000+ security & framework tests",
      "Node 24+, Bun, Deno, Cloudflare, Vercel",
    ],
    nameNote: (
      <>
        <span className="font-medium text-foreground">ᜇᜎᜓᜌ᜔</span> Daloy means{" "}
        <span className="text-foreground">flow</span> in Tagalog (pronounced{" "}
        <span className="whitespace-nowrap text-foreground">da-loy</span>).
      </>
    ),
    aboutLabel: "About",
    aboutHref: "/about",
    nameLabel: "The name",
    nameHref: "/about-the-name",
    tutorialLabel: "Bookstore tutorial",
  },
  security: {
    eyebrow: "Security & Supply Chain",
    title: "Built assuming agents take shortcuts and attackers use frontier models",
    body: "Developer typing speed is no longer the bottleneck. Runtime safety and supply-chain integrity are. DaloyJS arms its defenses on new App(), refuses to boot in production when security wiring is broken, and forces any opt-out to be loud in code review.",
  },
  features: {
    secureDefaults: {
      title: "Core-enforced guardrails + refuse-to-boot checks",
      body: "Every new App() auto-applies secureHeaders(), streamed body limits, request timeouts, prototype-pollution-safe strict-UTF-8 JSON parsing, path-traversal rejection, cross-origin write protection, and fail-closed 5xx redaction. In production, startup refuses weak session secrets, wildcard CORS (including canary-tested origin: () => true predicates), session() without csrf(), responseCache() mounted before rateLimit() or tenancy(), and unauthenticated MCP or A2A routes. Turning off defaults requires both secureDefaults: false and acknowledgeInsecureDefaults: true.",
      badges: [
        "Auto secureHeaders()",
        "Cross-origin write guard",
        "Refuse-to-boot guards",
        "Body limits & timeouts",
        "Prototype pollution defense",
        "Fail-closed 5xx redaction",
      ],
    },
    zeroDeps: {
      title: "Zero runtime dependencies",
      body: "Installing @daloyjs/core adds zero transitive packages. No install-script payloads to audit, no hidden dependency tree to poison, and no surprise CVEs from packages you never chose.",
      stat: {
        value: "0",
        label: "transitive packages in @daloyjs/core",
      },
    },
    supplyChain: {
      title: "Supply-chain-hardened scaffolds & daloy doctor",
      body: "Scaffold with pnpm in create-daloy and your workspace ships hardened from commit one: ignoreScripts blocks lifecycle-script payloads, a 24-hour minimumReleaseAge waits out freshly published compromised versions, and verifyStoreIntegrity guards installs. Add the security bundle for SHA-pinned GitHub Actions, lockfile source verification, non-root containers, and daloy doctor to audit production security posture in CI.",
      badges: [
        "ignoreScripts",
        "24h minimumReleaseAge",
        "verifyStoreIntegrity",
        "Pinned SHA Actions",
        "daloy doctor CI audit",
      ],
    },
    aiNative: {
      title: "Default-deny auth, SSRF guards & agent tripwires",
      body: "Enable requireAuth: true and no agent can ship a silent public route without writing public: true (with a runtime 500 fail-closed check if an auth hook is skipped). Pair it with fetchGuard() for outbound SSRF defense, timing-safe crypto, and a scaffolded AGENTS.md that instructs coding agents never to weaken security checks.",
      badges: ["requireAuth: true", "fetchGuard() SSRF", "AGENTS.md tripwire"],
    },
    streaming: {
      title: "Hardened streaming & observability",
      body: "Backpressure-safe SSE and NDJSON helpers bounded by framework timeouts, plus OpenTelemetry tracing spans and structured logs so you can spot anomalous traffic and abuse fast.",
      badges: [
        "Backpressure-safe SSE",
        "NDJSON streaming",
        "OTel HTTP server spans",
      ],
    },
    portable: {
      title: "One security posture across five runtimes",
      body: "The core only sees Request → Response. Deploy the exact same app and the exact same security guards on Node 24+, Bun, Deno, Cloudflare Workers, Vercel, Fastly Compute, and AWS Lambda.",
      badges: [
        "Node 24+",
        "Bun",
        "Deno",
        "Cloudflare Workers",
        "Vercel",
        "AWS Lambda",
      ],
    },
    contractFirst: {
      title: "Schemas as an ingress & egress firewall",
      body: "Agents love returning raw database rows and accepting arbitrary JSON. Strict request schemas block mass assignment on the way in, response schemas strip unintended fields on the way out, and OpenAPI 3.1 + contract tests come along for free.",
      badges: [
        "Blocks mass assignment",
        "Prevents response leaks",
        "OpenAPI 3.1 spec",
        "Built-in contract tests",
      ],
    },
    typedClients: {
      title: "Typed clients without manual glue",
      body: "Because every route already enforces its request and response boundary, pnpm gen emits a typed Hey API fetch SDK automatically with zero hand-maintained client code.",
      badges: ["pnpm gen", "Zero config", "Typed fetch SDK"],
    },
    batteries: {
      title: "First-party security & ops plumbing",
      body: "Edge-friendly encrypted sessions, CSRF protection, JWT/JWKS verification with pinned algorithms, WebSockets sharing HTTP rate-limit buckets, structured logs, and graceful shutdown: built in, still with zero runtime dependencies.",
      badges: [
        "JWKS & pinned JWT algs",
        "CSRF & edge sessions",
        "WebSocket rate limits",
        "Graceful shutdown",
      ],
    },
  },
  benchmarks: {
    eyebrow: "Benchmarks & Performance",
    title: "Fast with every security guard turned on",
    body: "Security defaults are useless if teams disable them to hit latency targets. These benchmarks measure DaloyJS throughput and cold starts with its core protections active, not stripped for a synthetic chart.",
  },
  mcp: {
    eyebrow: "Authenticated AI Surfaces",
    title: "Ship MCP & A2A endpoints without opening a backdoor",
    intro: (
      <>
        The{" "}
        <a
          href="https://modelcontextprotocol.io"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-4"
        >
          Model Context Protocol
        </a>{" "}
        (MCP) lets AI agents call your backend tools directly, which makes an
        unprotected MCP route a gift to attackers. DaloyJS lets you expose
        guarded MCP servers from core and read these docs over MCP.
      </>
    ),
    serverTitle: "Auth-gated MCP servers out of the box",
    serverBody: (
      <>
        Build MCP servers from <code>@daloyjs/core</code> alone, zero extra SDK
        packages: Streamable HTTP transport, strict tool input validation, and a
        production boot guard that refuses to start if an MCP route has no auth
        hook in scope (and fails closed with 500 at runtime if that hook did not
        run).
      </>
    ),
    serverCta: "Build a guarded MCP server →",
    serverSnippet: MCP_SERVER_SNIPPET,
    docsTitle: "Let your coding agent read the security docs over MCP",
    docsBody:
      "A public, read-only endpoint your AI coding agent can query directly so it uses real DaloyJS security primitives instead of hallucinating insecure middleware.",
    endpointTitle: "Endpoint",
    endpointBody: "Point any MCP-compatible client at this URL:",
    tools: {
      search_docs: "Keyword search across every docs page, ranked by relevance.",
      get_doc: "Read the full text of one page by its route or slug.",
      list_docs: "Browse every available documentation page in one call.",
    },
    configLabel: "Add it to your MCP client config",
    stdioNote: "Using a stdio-only client? Bridge it with",
  },
  contracts: {
    eyebrow: "Blast-Radius Boundaries",
    title: "Enforce the boundary before an agent ships a leak",
    body: "When coding agents generate your routes, schemas are not about saving keystrokes. They are the runtime firewall that rejects unexpected input fields (mass assignment), strips sensitive database columns from responses, and forces auth checks to stay wired.",
    helloWorld: HELLO_WORLD,
  },
  scalar: {
    title: "Live Scalar API reference, generated automatically",
    body: (
      <>
        Because every route already declares its enforced schema boundary,{" "}
        <code>docs: true</code> on the <code>App</code> constructor mounts
        Scalar at <code>/docs</code> and the live OpenAPI 3.1 spec at{" "}
        <code>/openapi.json</code> with zero extra plugins.
      </>
    ),
    footer:
      "Always in sync with your enforced routes. Prefer Swagger UI or Redoc? Both are one config field away.",
    guideCta: "OpenAPI & docs UI guide →",
  },
  comparison: {
    eyebrow: "Why Security-First Wins",
    title: "What other frameworks leave to plugins and willpower",
    body: "Most TypeScript frameworks give you a router and wish you luck. DaloyJS bakes the runtime security perimeter, boot-time audits, and supply-chain hardening into the default path.",
    youWant: "You want",
    todayPrefix: "Elsewhere:",
    todaysBest: "Typical stack",
    daloyGives: "What DaloyJS gives you",
    rows: [
      {
        want: "Refuse-to-boot production security checks",
        best: "Manual code review & hope",
        give: "Startup refuses weak secrets, wildcard CORS, missing CSRF, cache-before-rateLimit, open MCP",
      },
      {
        want: "Default-deny route auth for agent-written code",
        best: "Per-route middleware you can forget",
        give: "requireAuth: true forces explicit public: true + fail-closed 500 if auth hook skipped",
      },
      {
        want: "Zero-dependency core & supply-chain hardening",
        best: "Transitive dependency trees",
        give: "0 runtime deps, ignoreScripts, 24h release cooldown, provenance-signed publishing",
      },
      {
        want: "Core request hardening & SSRF defense",
        best: "Helmet + separate parsers + custom fetch wrappers",
        give: "Auto secureHeaders(), body limits, timeouts, safeJsonParse, cross-origin write guard, fetchGuard()",
      },
      {
        want: "Multi-runtime portability with the same guards",
        best: "Hono (edge) or Fastify (Node.js only)",
        give: "One Web-Standards core for Node, Bun, Deno, Cloudflare Workers, Vercel, and AWS Lambda",
      },
      {
        want: "Ingress/egress schema firewall + OpenAPI & SDK",
        best: "Fastify plugins + separate OpenAPI & codegen wiring",
        give: "Strict request/response validation, live OpenAPI 3.1, and pnpm gen Hey API SDK built in",
      },
    ],
  },
  cta: {
    title: "Stop trusting PR skims to stop frontier-model attacks",
    body: "Scaffold a hardened TypeScript backend in seconds with zero runtime dependencies, refuse-to-boot security guards, install-script blocking, a 24-hour release cooldown, and daloy doctor for CI. Same hardened app runs on Node, Bun, Deno, Cloudflare Workers, and Vercel.",
    install: "Install DaloyJS",
    tutorial: "Build a bookstore API",
    source: "View source",
  },
  support: {
    eyebrow: "Support the project",
    title: "If DaloyJS saves you time, you can buy me a coffee",
    body: "DaloyJS is free and MIT-licensed. If the docs, posts, or the framework itself helped you ship something with a little less drama, coffee is a perfectly reasonable way to keep the work going.",
    coffee: "Buy me a coffee",
    blog: "Read the blog",
  },
};
