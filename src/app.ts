import { Router } from "./router.js";
import {
  WebSocketRegistry,
  normalizeWebSocketOptions,
  type WebSocketHandler,
} from "./websocket.js";
import { readNodeEnv } from "./internal-env.js";
import { AUTH_OPTIONAL_PASS, AUTH_RAN } from "./internal-auth.js";
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  InternalError,
  nodeEnvRevealsErrorDetail,
  MethodNotAllowedError,
  NotFoundError,
  PayloadTooLargeError,
  RequestTimeoutError,
  TooManyRequestsError,
  UnauthorizedError,
  UnsupportedMediaTypeError,
  ValidationError,
  type RequestTimeoutStatus,
} from "./errors.js";
import { validate, type StandardSchemaV1 } from "./schema.js";
import {
  readBodyLimited,
  safeJsonParse,
  safeJsonParseLimited,
  randomId,
  assertInboundHeaderGuards,
  DEFAULT_MAX_HEADER_COUNT,
  assertStrongSecret,
  timingSafeEqual,
  isForbiddenObjectKey,
  isJsonMediaType,
  mediaTypeEssence,
} from "./security.js";
import {
  createLogger,
  noopLogger,
  sanitizeUrlForLog,
  type Logger,
} from "./logger.js";
import {
  createAppTelemetry,
  type AppTelemetry,
  type TelemetryOptions,
} from "./otlp.js";
import type {
  BaseContext,
  HttpMethod,
  Hooks,
  PathString,
  RequestSchemas,
  ResponsesMap,
  RouteDefinition,
} from "./types.js";
import {
  generateOpenAPI,
  openapiToYAML,
  type OpenAPIInfo,
  type OpenAPIOptions,
} from "./openapi.js";
import { isSchemaValidatedResponse, markDisconnectResponse } from "./internal-response.js";
import {
  asyncapiHtml,
  docsContentSecurityPolicy,
  redocHtml,
  scalarHtml,
  swaggerUiHtml,
  type DocsAssetOptions,
  type DocsAuthLauncherOptions,
  type DocsContentSecurityPolicyOptions,
  type RedocConfiguration,
  type ScalarJsonValue,
  type ScalarReferenceConfiguration,
  type SwaggerUiConfiguration,
} from "./docs.js";
import {
  generateAsyncAPI,
  asyncapiToYAML,
  type AsyncAPIInfo,
  type AsyncAPIServer,
} from "./asyncapi.js";
import {
  secureHeaders as secureHeadersMiddleware,
  AUTH_HOOK_MARKER,
  COMBINED_BEFORE_HANDLE_LAYERS,
  type CombinedBeforeHandleLayers,
  CORS_HOOK_MARKER,
  CORS_ORIGIN_ALLOW_MARKER,
  CORS_RESPONSE_DECORATOR,
  CORS_WILDCARD_ORIGIN_MARKER,
  CSRF_HOOK_MARKER,
  _mergePreBodyWithEarlyRejections,
  _replayOrderedBundles,
  _orderBeforeHandleForReplay,
  REQUIRE_SCOPES_AGGREGATE_KEY,
  REQUIRE_SCOPES_HOOK_MARKER,
  SECURE_HEADERS_MARKER,
  type CorsOriginAllow,
  type SecureHeadersOptions,
} from "./middleware.js";
import { COMPRESSION_HOOK_MARKER } from "./compression.js";
import { SESSION_HOOK_MARKER, SESSION_SECRETS_MARKER } from "./session.js";
import {
  loadShedding as loadSheddingMiddleware,
  type LoadSheddingOptions,
} from "./load-shedding.js";
import {
  httpMetrics,
  MetricsRegistry,
  PROMETHEUS_CONTENT_TYPE,
  type HttpMetricsOptions,
} from "./metrics.js";
import {
  Scheduler,
  type TaskDefinition,
  type TaskHandler,
} from "./scheduler.js";
import {
  createJobQueue,
  createJobWorker,
  JobConfigError,
  MemoryJobStore,
  type JobHandler,
  type JobQueue,
  type JobQueueOptions,
  type JobStore,
  type JobWorker,
  type JobWorkerOptions,
} from "./jobs.js";
import { securitySchemeRequiresPayloadAuth } from "./security-schemes.js";
import {
  assertBehindProxy,
  FORWARDED_TRUST_MARKER,
  resolveClientIp,
  type BehindProxyConfig,
} from "./conn-info.js";
import { ipRateLimitIdentity, parseIp } from "./ip-match.js";
import {
  CLIENT_CERT_HEADER_MODE,
  type ClientCertHeaderModeMarker,
} from "./mtls.js";
import {
  markRequestAbandoned,
  requestFinalizersEnabled,
  runRequestFinalizers,
} from "./request-finalizers.js";

const AUTO_SECURE_HEADERS_MARKER: unique symbol = Symbol.for(
  "daloyjs.app.autoSecureHeaders",
);

/**
 * Module-level latch shared across every {@link App} constructed in the same
 * process. Ensures `unhandledRejection` / `uncaughtException` handlers are
 * registered at most once — installing them twice would log the same crash
 * twice (and once per listener thereafter), polluting the final exit signal.
 */
let crashHandlersInstalled = false;
let activeCrashLogger: Logger | undefined;
function setActiveCrashLogger(log: Logger): void {
  activeCrashLogger = log;
}
/** @internal Test-only helper to reset the latch between tests. */
export function _resetCrashHandlersForTests(): void {
  crashHandlersInstalled = false;
  activeCrashLogger = undefined;
}

/**
 * Once-per-process latch for the `secureDefaults: false` warning log.
 * Multiple `new App({ secureDefaults: false })` instances in the same
 * process share one log entry instead of flooding the access log with
 * duplicate warnings on every construction.
 */
let insecureDefaultsLoggedThisProcess = false;
/** @internal Test-only helper to reset the latch between tests. */
export function _resetInsecureDefaultsLogForTests(): void {
  insecureDefaultsLoggedThisProcess = false;
}

/**
 * Once-per-process latch for the "production-only secure-default guard skipped
 * because the runtime environment is indeterminate" warning (see
 * {@link App.warnIndeterminateEnvSecurity}). Mirrors
 * {@link insecureDefaultsLoggedThisProcess}: one heads-up per process, not one
 * per `App` / per `.use()` call.
 */
let indeterminateEnvSecurityWarnedThisProcess = false;
/** Once-per-process latch for the unrecognized-NODE_ENV warning. */
let unrecognizedNodeEnvWarned = false;
/** @internal Test-only helper to reset the indeterminate-env warning latch. */
export function _resetIndeterminateEnvWarningForTests(): void {
  unrecognizedNodeEnvWarned = false;
  indeterminateEnvSecurityWarnedThisProcess = false;
}

/**
 * Named security posture preset. Currently only one value is supported:
 *
 * - `"internal-service"` — relaxes the *topology-dependent* defaults that
 *   only make sense when an HTTP boundary faces a browser or the public
 *   internet (auto `secureHeaders`, cross-origin write guard, the
 *   session+state-changing-route CSRF boot guard, and the unconfigured
 *   `X-Forwarded-*` guard). Everything that protects the service from
 *   malformed input, confused dependencies, or compromised callers —
 *   body limits, request timeouts, JWT algorithm allowlists, weak-secret
 *   refuse-to-boot, `cors({ origin: '*' })` refuse-to-boot, anonymous
 *   stateful plugin refuse-to-boot, `crashOnUnhandledRejection`, schema
 *   strictness, prototype-pollution-safe parsers, SSRF-safe `fetchGuard`
 *   defaults, RFC 9457 problem+json redaction — stays on. Per-knob
 *   options still win (`secureHeaders: { ... }` re-enables it on top of
 *   the preset). The preset choice is logged once at boot under the
 *   `security.preset.applied` event so operators can audit the posture
 *   without reading code.
 *
 * Topology presets are intentionally a small, curated set — they are NOT
 * a master "disable everything" knob. If you really need to disable the
 * entire secure-by-default surface, use the explicit
 * {@link AppOptions.secureDefaults} `false` escape hatch.
 *
 * @since 0.34.0
 */
export type SecurityPreset = "internal-service";

/**
 * The exact set of fields the `"internal-service"` preset flips off when
 * the caller has not set them explicitly. Surfaced through the boot
 * audit log entry so operators can see which guards the preset turned
 * off without re-reading the framework source.
 */
const INTERNAL_SERVICE_PRESET_DISABLED: readonly string[] = Object.freeze([
  "secureHeaders auto-install",
  "corsCrossOriginGuard (state-changing cross-origin write rejection)",
  "csrf boot guard (session() + state-changing route)",
  "unconfigured X-Forwarded-* / trustProxy guard",
]);

/**
 * Defaults that the `"internal-service"` preset keeps on. Logged at boot
 * alongside the disabled list so the audit entry shows the full posture.
 */
const INTERNAL_SERVICE_PRESET_KEPT: readonly string[] = Object.freeze([
  "bodyLimitBytes (1 MiB default)",
  "jsonMaxKeys (10k) + jsonMaxDepth (50) structural limits",
  "requestTimeoutMs (30 s default)",
  "crashOnUnhandledRejection (production)",
  "weak session secret refuse-to-boot",
  "cors({ origin: '*' }) refuse-to-boot",
  "anonymous stateful plugin refuse-to-boot",
  "stripServerHeaders",
  "RFC 9457 problem+json prod redaction",
  "JWT algorithm allowlist + timingSafeEqual credential comparison",
  "prototype-pollution-safe parsers + isForbiddenObjectKey",
  "fetchGuard() SSRF defaults",
  "schema .strict() + response validation when enabled",
]);

/**
 * List of secure-by-default surfaces disabled when `secureDefaults: false`
 * is set. Surfaced through the once-per-process `error` log so the operator
 * sees exactly which guards are off.
 */
const DISABLED_BY_INSECURE_DEFAULTS: readonly string[] = Object.freeze([
  "secureHeaders auto-install",
  "cross-origin guard for state-changing requests",
  "crash-on-unhandled-rejection (production)",
  "first-request X-Forwarded-* / trustProxy guard",
  "session() + state-changing route requires csrf() boot guard",
  "weak session secret refuse-to-boot",
  "cors({ origin: '*' }) refuse-to-boot",
  "anonymous stateful plugin refuse-to-boot",
]);

/**
 * The exact RFC 7231 + RFC 5789 HTTP-method allowlist.
 * The framework refuses any other method at route-registration time so
 * `TRACE`, `CONNECT`, and WebDAV verbs (`MKCOL`, `COPY`, `PROPFIND`,
 * `MOVE`, etc.) cannot bypass the strict Content-Type / body-on-GET /
 * TRACE-and-CONNECT-refusal defaults. The set mirrors the `HttpMethod`
 * union exported from `./types.ts`.
 *
 * @internal
 */
const CANONICAL_HTTP_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * Configuration accepted by {@link App}'s constructor. Every field is
 * optional; sensible production defaults are applied.
 *
 * @since 0.1.0
 */
export interface AppOptions {
  /** OpenAPI document metadata */
  title?: string;
  /** OpenAPI `info.version`. Falls back to the host package manifest version, then `"0.0.0"`. */
  version?: string;
  /** OpenAPI `info.description`. Falls back to the host package manifest description. */
  description?: string;

  /**
   * Topology-aware security posture preset. See {@link SecurityPreset}.
   *
   * - `"internal-service"` — for service-to-service deployments behind a
   *   service mesh, sidecar, or private network. Turns off the
   *   browser-/edge-only guards (auto `secureHeaders`, cross-origin write
   *   guard, session+state-changing CSRF boot guard, unconfigured
   *   `X-Forwarded-*` guard) while keeping every input-, parser-,
   *   credential-, and SSRF-level guard on. The choice is logged once at
   *   boot under the `security.preset.applied` event. Per-knob options
   *   you pass alongside the preset still win.
   *
   * Omit (default) for browser-facing / public APIs.
   *
   * @since 0.34.0
   */
  preset?: SecurityPreset;

  /** Validate handler responses against declared response schemas. Default: true. */
  validateResponses?: boolean;

  /**
   * OpenTelemetry OTLP push export. `true` (or an options object) exports the
   * app logger's output as OTLP logs and records `http.server.request.duration`
   * per the OTel HTTP semantic conventions, pushed to the collector named by
   * the standard `OTEL_EXPORTER_OTLP_*` environment variables. Add
   * `traces: true` to also trace every matched route and push the spans. A silent no-op
   * when no endpoint is configured, so it is safe to keep enabled in
   * development. Export failures never affect request serving. Isolate
   * runtimes must go through `toFetchHandler` / `toLambdaHandler` so a
   * per-request flush actually runs. See {@link TelemetryOptions}.
   *
   * @since 1.2.0
   */
  telemetry?: boolean | TelemetryOptions;

  /**
   * Hard cap on request body size in bytes, applied to every route: bodies
   * parsed against a schema, and bodies a handler reads itself from
   * `ctx.request` (`text()`, `json()`, `arrayBuffer()`, `formData()`, the
   * `body` stream, `clone()`). Over the cap answers `413`. Default: 1 MiB.
   *
   * @throws Error at construction when not a finite non-negative integer.
   */
  bodyLimitBytes?: number;

  /**
   * Reject requests whose Content-Type isn't in this allowlist (when a body
   * schema is declared). Each entry is a media type (`application/json`);
   * parameters such as `charset` are ignored, and a value matches only when
   * its type/subtype equals an entry. A substring inside another type or a
   * parameter (`text/plain; charset=application/json`) does not match.
   */
  allowedContentTypes?: string[];

  /**
   * Per-request timeout in ms covering the `preBody` / `beforeHandle` /
   * `afterHandle` hooks, the request-body read and the handler, measured from
   * the first asynchronous step. Default: 30000. Set 0 to disable. On timeout
   * the framework aborts `ctx.request.signal` (cooperative cancellation of
   * downstream I/O) and responds `408` (see {@link AppOptions.requestTimeoutStatus}
   * and {@link RequestTimeoutError}). It does
   * not forcibly stop CPU-bound work, and `onSend` / `onResponse` and response
   * streaming are not bounded by it. `concurrencyLimit()` slots,
   * `idempotency()` reservations and the shutdown drain stay held until a
   * timed-out step actually settles (at most 10 x `requestTimeoutMs`).
   *
   * @throws Error at construction when not a finite non-negative integer.
   */
  requestTimeoutMs?: number;

  /**
   * Status the {@link AppOptions.requestTimeoutMs} deadline answers with.
   * Default `408`. `408 Request Timeout` (RFC 9110 section 15.5.9) tells the
   * client *it* was too slow; set `504` when the deadline mostly trips on slow
   * upstream work (an LLM, another API) so monitoring counts it as a server
   * error and clients do not treat it as their fault, or `503` for a
   * temporarily overloaded service. The problem `type` stays
   * `https://daloyjs.dev/errors/request-timeout` either way. Only the handler
   * deadline is affected: the Node adapter still answers `408` when a client
   * is too slow to send its headers or body.
   *
   * @defaultValue 408
   * @throws Error at construction for any value other than `408`, `503`, or `504`.
   * @since 1.10.0
   */
  requestTimeoutStatus?: RequestTimeoutStatus;

  /**
   * Maximum number of distinct request header fields accepted before the
   * request is rejected with `431 Request Header Fields Too Large`. This is
   * the runtime-portable, application-tier defence against header-*count*
   * amplification (the dimension abused by the "HTTP/2 Bomb", where
   * per-header server-side bookkeeping — not header size — is the
   * amplifier). It complements the native header-count caps a runtime/proxy
   * terminating HTTP/2 must apply (NGINX `max_headers`, Node
   * `server.maxHeadersCount`). Set `0` to disable. Default: 100.
   *
   * @since 0.38.0
   */
  maxHeaderCount?: number;

  /**
   * Maximum number of keys (summed across every object in the tree) permitted
   * when parsing a JSON request body. This bounds "hash-flood" / wide-object
   * attacks that easily fit inside `bodyLimitBytes` (e.g. 40 000 tiny keys).
   * Applies to top-level objects and all nested objects. Set to 0 to disable.
   * Default: 10 000.
   *
   * Exposed in `getSecurityPosture()` and audited by `daloy doctor`.
   *
   * @since 1.0.0
   */
  jsonMaxKeys?: number;

  /**
   * Maximum nesting depth permitted for JSON request bodies (objects and arrays).
   * Prevents deeply-nested structures that can consume excessive CPU/memory
   * during schema validation or handler processing. Set to 0 to disable.
   * Default: 50.
   *
   * Exposed in `getSecurityPosture()` and audited by `daloy doctor`.
   *
   * @since 1.0.0
   */
  jsonMaxDepth?: number;

  /**
   * Per-request limits applied when parsing `multipart/form-data` bodies.
   * These run in addition to `bodyLimitBytes`. Use them to cap the size of
   * any single uploaded file, the total number of fields, and the total
   * number of file uploads accepted in one request.
   */
  multipart?: {
    /** Reject any single file whose `size` exceeds this many bytes. */
    maxFileBytes?: number;
    /** Reject the request if it carries more than this many fields total. */
    maxFields?: number;
    /** Reject the request if it carries more than this many file uploads. */
    maxFiles?: number;
  };

  /**
   * Production mode: enables the production boot guards and turns off
   * auto-mounted docs. Default: `NODE_ENV === "production"`.
   *
   * 5xx problem `detail` is redacted unless the environment is positively
   * development or test (`env: "development" | "test"`, or `NODE_ENV` set to
   * one of those). `production: false` on its own does not reveal it, so an
   * unset environment never sends exception messages to clients.
   */
  production?: boolean;

  /**
   * Explicit runtime environment. Takes precedence over `NODE_ENV` and
   * {@link AppOptions.production}. When set, a one-time `warn` is logged if
   * the value disagrees with `process.env.NODE_ENV` so deploy mismatches
   * surface loudly instead of silently shipping a misconfigured production
   * build. Accepted values mirror the canonical Node ecosystem strings.
   *
   * @throws Error at construction when set to anything other than
   *   `"development"`, `"production"` or `"test"` (for example `"Production"`,
   *   `"staging"` or `""`), since an unrecognized value would otherwise
   *   resolve to non-production and disable the production boot guards and
   *   5xx detail redaction. Validated since 1.20.0.
   * @since 0.15.0
   */
  env?: "development" | "production" | "test";

  /**
   * Hostnames this app answers for. A request whose `Host` (the hostname in
   * `request.url`, port ignored, case-insensitive) is not listed gets `400`
   * before routing. An entry starting with `.` matches that domain and every
   * subdomain (`.example.com` covers `example.com` and `api.example.com`).
   *
   * Security: the cross-origin guard compares `Origin` with the request's own
   * host, so a DNS-rebinding page (whose `Origin` and `Host` are both the
   * attacker's name) passes it. An allowlist closes that. Unset, every host is
   * accepted, except that `serve()` on Node, Bun and Deno defaults to
   * localhost, `*.localhost` and IP literals when the environment is
   * positively development.
   *
   * @throws Error at construction for an empty list, `"*"`, or an entry that is
   *   not a plain hostname.
   * @since 1.5.3
   */
  allowedHosts?: readonly string[];

  /**
   * Refuse to register any route that has no authentication hook (a built-in
   * auth middleware or `markAuthHook(...)`) in its effective hook chain,
   * unless the route sets `public: true`. Enforced at registration in every
   * environment. Framework routes that are public by design (docs, OpenAPI,
   * health, metrics, CSP reports, MCP/A2A preflight and the Agent Card) are
   * already marked.
   *
   * Register auth with `app.use(...)` (or `new App({ hooks })`) before the
   * routes it should cover: hooks apply to routes registered after them.
   *
   * @since 1.5.3
   */
  requireAuth?: boolean;

  /**
   * Strip the `Server` and `X-Powered-By` response headers from every
   * response (including those produced by user middleware). Defaults to
   * `true` — fingerprinting parity with the rest of the secure-by-default
   * surface. Set `false` only when you need the headers for downstream
   * observability tooling.
   *
   * @since 0.15.0
   */
  stripServerHeaders?: boolean;

  /**
   * Opt in to advertising the framework with an `X-Powered-By` response
   * header, which is what technology profilers such as the Wappalyzer
   * browser extension match on. Off by default: disclosing the stack helps
   * attackers pick exploits.
   *
   * - `true` sends `X-Powered-By: DaloyJS` (no version, on purpose).
   * - A string sends that exact value, e.g. `"DaloyJS/1.18.0"`. It must be
   *   1–128 printable ASCII characters with no leading/trailing space.
   *
   * The header is stamped after the `stripServerHeaders` pass, so any
   * upstream `X-Powered-By` is replaced, never duplicated.
   *
   * @throws {Error} At construction when the string is empty, too long, or
   *   contains control/non-ASCII characters (header-injection guard).
   * @since 1.19.0
   */
  poweredBy?: boolean | string;

  /**
   * Master switch for the secure-by-default surface (auto-applied
   * {@link secureHeaders}, cross-origin guard for state-changing requests
   * when no {@link cors} hook allows the request origin). Defaults to `true`
   * in `@daloyjs/core@0.16.0` and later. Per-feature opt-outs
   * (`secureHeaders: false`, `corsCrossOriginGuard: false`) remain available
   * when this is left on. Pass `false` to restore the pre-0.16 behavior
   * wholesale.
   *
   * @since 0.16.0
   */
  secureDefaults?: boolean;

  /**
   * Master-flag escape hatch acknowledgement. Required when
   * {@link AppOptions.secureDefaults} is `false` AND the resolved
   * environment is production. Setting this to `true` confirms that the
   * caller understands every secure-by-default surface is being disabled
   * wholesale and accepts the resulting attack surface — refusing-to-construct in
   * production by default prevents the "developer flipped `secureDefaults`
   * off while debugging and shipped to production" class of accidents.
   * Whenever `secureDefaults: false` is set (in any environment), the
   * framework logs a once-per-process `error` naming every default that
   * the flag turned off.
   *
   * @since 0.26.0
   */
  acknowledgeInsecureDefaults?: boolean;

  /**
   * Auto-install {@link secureHeaders} as a global hook so every response
   * carries hardened defaults (HSTS, X-Frame-Options, nosniff, strict
   * referrer, COOP/CORP, default CSP, etc.). Active when
   * {@link AppOptions.secureDefaults} is not `false`. Pass `false` to skip
   * the auto-install (you may still register your own `secureHeaders()` via
   * `app.use(...)`). Pass an options object to override the defaults of the
   * auto-installed instance.
   *
   * @since 0.16.0
   */
  secureHeaders?: SecureHeadersOptions | false;

  /**
   * Reject state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`) that
   * carry a cross-origin `Origin` header when no {@link cors} hook in the
   * matched route's hook chain allows that origin. Active when
   * {@link AppOptions.secureDefaults} is not `false`. Returns
   * `403 application/problem+json` so the rejection is loud at the network
   * boundary instead of silently allowing a CSRF / SSRF surface. Set to
   * `false` if you intentionally serve a cross-origin API without `cors()`
   * (rare; almost always a misconfiguration).
   *
   * @since 0.16.0
   */
  corsCrossOriginGuard?: boolean;

  /**
   * Declare whether the application sits behind a trusted reverse proxy
   * that populates `X-Forwarded-*` headers (load balancer, CDN, Vercel,
   * Cloudflare, AWS ALB, etc.). The value is opt-in tri-state for the
   * first-request guard:
   *
   * - `undefined` (default) — *unconfigured*. The framework returns
   *   `500 problem+json` on the first request that carries an
   *   `X-Forwarded-*` header so a misconfigured proxy chain cannot silently
   *   leak spoofed client IPs to the rate limiter, audit logs, or
   *   request-id propagation. Disabled when {@link AppOptions.secureDefaults}
   *   is `false`.
   * - `true` — *trust*. The framework reads `X-Forwarded-*` without
   *   suspicion. Use only when every request passes through a proxy chain
   *   you control.
   * - `false` — *explicitly do not trust*. The framework ignores
   *   `X-Forwarded-*` even when present and silences the unconfigured-proxy
   *   guard. Use when the application is exposed directly to the public
   *   internet on purpose.
   *
   * @since 0.17.0
   */
  trustProxy?: boolean;

  /**
   * Declarative reverse-proxy posture (since `0.24.0`). Supersedes the
   * boolean {@link AppOptions.trustProxy} with a structured value that
   * simultaneously configures rate-limit keying, TLS enforcement, request-IP
   * resolution, and the `X-Forwarded-*` accept policy from a single source
   * of truth.
   *
   * - `"none"` — refuse `X-Forwarded-*` entirely.
   * - `"loopback"` — trust only when the immediate peer is `127.0.0.1` / `::1`.
   * - `{ hops: N }` — trust the proxy chain when exactly N hops sit between
   *   Daloy and the public internet; reads the (N+1)-from-rightmost IP.
   * - `{ cidrs: [...] }` — trust only when the immediate peer's address
   *   falls inside one of the supplied CIDR ranges.
   *
   * When supplied, the legacy {@link AppOptions.trustProxy} guard is
   * considered satisfied (the framework knows what to do with forwarded
   * headers without further input).
   *
   * @since 0.24.0
   */
  behindProxy?: BehindProxyConfig;

  /**
   * Opt-out for the boot guard that refuses to start an App which
   * registers {@link session} and any state-changing route without a
   * matching {@link csrf} hook. Set to `"off"` to acknowledge that you
   * intentionally accept cookie-authenticated POST / PUT / PATCH / DELETE
   * requests without CSRF protection (SPA + bearer-token apps, internal
   * services on a private network, etc.). Leave unset (the default) for
   * any browser-facing API: the boot error includes one-line copy-paste
   * remediation. Disabled when {@link AppOptions.secureDefaults} is `false`.
   *
   * @since 0.17.0
   */
  csrf?: "off";

  /**
   * Install Node-process-level crash handlers for `unhandledRejection` and
   * `uncaughtException` that log the error through the pluggable logger at
   * `fatal` and exit with code `1`. Idempotent across multiple `new App()`
   * calls in the same process — handlers are installed once per process via
   * a module-level latch and re-use the most recently constructed App's
   * logger. Default: `true` in production when
   * {@link AppOptions.secureDefaults} is not `false`. Pass `false` to opt
   * out (long-running CLI processes / test harnesses that intentionally
   * swallow rejections may want this). No-op on runtimes without
   * `process.on` (Cloudflare Workers / Vercel / Fastly).
   *
   * @since 0.18.0
   */
  crashOnUnhandledRejection?: boolean;

  /**
   * HTTP status code used in access logs when a request handler completes
   * but the client has already disconnected (`request.signal.aborted`).
   * Defaults to `499` (nginx convention: "Client Closed Request"). Must be
   * an integer in the inclusive range `[400, 499]`; values outside that
   * range cause the constructor to throw. Set to disable the rewrite by
   * keeping the handler's original status: pass `0`.
   *
   * The client receives no response (the connection is gone); this option
   * only controls how the access log line classifies the request so
   * disconnect storms do not look like 5xx errors in dashboards.
   *
   * @since 0.20.0
   */
  disconnectStatusCode?: number;

  /**
   * Install the {@link loadShedding} pressure monitor as a global hook.
   * `true` uses the defaults (event-loop delay at most 1 s, event-loop
   * utilization at most 0.98, sample interval 1 s). Pass an options object to
   * override individual thresholds.
   *
   * Active when {@link AppOptions.secureDefaults} is not `false`.
   *
   * @since 0.20.0
   */
  loadShedding?: boolean | LoadSheddingOptions;

  /** Pluggable logger. Default: structured JSON logger at "info" (or noop in test). */
  logger?:
  | Logger
  | { level?: "trace" | "debug" | "info" | "warn" | "error" | "fatal" }
  | false;

  /**
   * Mock mode: instead of running handlers, return the first declared response example
   * (or an empty body matching the schema). Useful for frontend teams.
   */
  mockMode?: boolean;

  /** Global hooks applied to every route. */
  hooks?: Hooks;

  /**
   * OpenAPI 3.1 document metadata used by the built-in auto-mounted
   * `/openapi.json` route and any other consumer that calls
   * `generateOpenAPI(app)` without its own options. When `info.title` /
   * `info.version` are omitted they fall back to the top-level
   * {@link AppOptions.title} / {@link AppOptions.version} fields, then to
   * `"DaloyJS API"` / `"0.0.0"`.
   *
   * @since 0.3.0
   */
  openapi?: AppOpenAPIOptions;

  /**
   * Enable the built-in API documentation surface — a `/openapi.json` route
   * that serves the live OpenAPI 3.1 spec and a `/docs` route that serves a
   * Scalar (default), Swagger UI, or Redoc HTML page that loads it. This is the
   * one-line equivalent of FastAPI's automatic `/docs` UI.
   *
   * - `false` (default) — never mount. Write your own with `generateOpenAPI`
   *   + `swaggerUiHtml` / `scalarHtml` for full control.
   * - `true` — always mount on `/openapi.json` and `/docs`.
   * - `"auto"` — mount when `NODE_ENV !== "production"`; otherwise skip. This
   *   is a "secure by default" choice: production deployments should opt in
   *   explicitly so internal APIs do not accidentally publish a browsable
   *   schema.
   * - object — full configuration (custom paths, UI choice, title, per-UI
   *   config, CSP overrides). The `enabled` field on the object can override the
   *   auto/prod rule.
   *
   * The default is `false` so adding a new `App({ ... })` to an existing app
   * never silently changes its public surface; scaffolded projects from
   * `create-daloy` set `docs: "auto"` so docs mount everywhere except production.
   *
   * @since 0.3.0
   */
  docs?: boolean | "auto" | DocsRouteOptions;
  /**
   * Enable the built-in AsyncAPI surface for your `app.ws()` channels — the
   * WebSocket counterpart to {@link AppOptions.docs}. Mirrors the same modes:
   *
   * - `false` (default) — never mount.
   * - `true` — always mount `/asyncapi.json`, `/asyncapi.yaml`, and an
   *   interactive `/asyncapi` UI (the official AsyncAPI React component, loaded
   *   from a CDN exactly like the Scalar / Swagger / Redoc OpenAPI viewers).
   * - `"auto"` — mount everywhere except production.
   * - object form — {@link AsyncAPIRouteOptions} for full control.
   *
   * The document is generated lazily per request, so `app.ws()` routes
   * registered after construction are included. With no WebSocket routes the
   * document simply has no channels.
   *
   * @since 0.42.0
   */
  asyncapi?: boolean | "auto" | AsyncAPIRouteOptions;
}

/**
 * Subset of {@link OpenAPIOptions} accepted by `new App({ openapi })`. All
 * fields are optional; `info.title` / `info.version` fall back to the
 * top-level {@link AppOptions.title} / {@link AppOptions.version}.
 *
 * @since 0.3.0
 */
export interface AppOpenAPIOptions {
  /** OpenAPI `info` object. `title`/`version` fall back to {@link AppOptions.title} / {@link AppOptions.version}, then the host package manifest. */
  info?: Partial<OpenAPIInfo>;
  /** `servers` array published in the generated document. */
  servers?: OpenAPIOptions["servers"];
  /** Security schemes stitched into `components.securitySchemes`. */
  securitySchemes?: OpenAPIOptions["securitySchemes"];
  /** OpenAPI 3.1 top-level `webhooks` operations, keyed by webhook name. */
  webhooks?: OpenAPIOptions["webhooks"];
}

/**
 * Configuration for the auto-mounted docs surface. Pass to
 * `new App({ docs: { ... } })` to override defaults; omit to take all
 * defaults.
 *
 * @since 0.3.0
 */
export interface DocsRouteOptions {
  /** Path the docs UI is served from. Default `"/docs"`. */
  path?: PathString;
  /** Path the OpenAPI 3.1 JSON spec is served from. Default `"/openapi.json"`. */
  openapiPath?: PathString;
  /**
   * Path the OpenAPI 3.1 YAML spec is served from. Default `"/openapi.yaml"`.
   * Set to `false` to disable the YAML route.
   *
   * @since 0.13.1
   */
  openapiYamlPath?: PathString | false;
  /**
   * Which built-in UI to render. Default `"scalar"` (smaller payload, modern
   * UI). `"swagger"` renders classic Swagger UI; `"redoc"` (since 0.39.0)
   * renders Redoc.
   */
  ui?: "scalar" | "swagger" | "redoc";
  /**
   * Scalar API reference UI configuration. Ignored unless `ui` is `"scalar"`.
   * When OpenAPI security schemes are configured and this object does not set
   * `authentication.preferredSecurityScheme`, DaloyJS selects the first scheme
   * so Scalar's developer console opens with an auth type ready to fill.
   */
  scalar?: ScalarReferenceConfiguration;
  /**
   * Swagger UI configuration, forwarded to `SwaggerUIBundle`. Ignored unless
   * `ui: "swagger"`. DaloyJS owns `url` and `dom_id`; credentials entered in
   * the Authorize dialog persist across reloads by default.
   *
   * @since 0.42.0
   */
  swagger?: SwaggerUiConfiguration;
  /**
   * Redoc UI configuration, forwarded to `Redoc.init`. Ignored unless
   * `ui: "redoc"`.
   *
   * @since 0.39.0
   */
  redoc?: RedocConfiguration;
  /**
   * Optional authorization launcher rendered into the docs page. Use it to
   * make Scalar, Swagger UI, and Redoc expose a consistent button that opens
   * a local login form or a third-party identity provider such as Entra ID,
   * Auth0, Better Auth, Clerk, Okta, Keycloak, or any OAuth2/OIDC provider.
   *
   * The button only starts the login/provider flow; API calls are still
   * authorized by the OpenAPI security scheme and the credentials entered or
   * stored by the selected docs UI.
   *
   * @since 0.43.0
   */
  auth?: DocsAuthLauncherOptions;
  /** Page `<title>`. Defaults to the resolved OpenAPI `info.title`. */
  title?: string;
  /**
   * Whether the docs mount. Defaults to `"auto"` for the object form (since
   * 1.5.5): mounted outside production only, like the top-level
   * `docs: "auto"`, so customizing the UI never publishes the route map by
   * accident. Pass `true` to mount in production too (a
   * `docs.public_in_production` warning is logged there), or `false` to skip.
   */
  enabled?: boolean | "auto";
  /**
   * Tags attached to the auto-mounted operations in the generated spec.
   * Default: `["Docs"]`. Pass an empty array to omit tags entirely.
   */
  tags?: string[];
  /**
   * Override the Content-Security-Policy applied to the docs HTML response.
   * Forwarded to {@link docsContentSecurityPolicy}.
   */
  csp?: DocsContentSecurityPolicyOptions;
  /**
   * Override the docs UI asset URLs and pin Subresource Integrity (SRI)
   * hashes so the browser refuses to execute a CDN asset whose bytes don't
   * match. Pair each `*Integrity` hash with a version-pinned `*Url`, or point
   * the URLs at self-hosted copies. See {@link DocsAssetOptions}.
   *
   * @since 0.37.0
   */
  assets?: DocsAssetOptions;
}

/**
 * Options for the auto-mounted AsyncAPI surface — the WebSocket-channel
 * counterpart to {@link DocsRouteOptions}. Enabled via {@link AppOptions.asyncapi}.
 *
 * @since 0.42.0
 */
export interface AsyncAPIRouteOptions {
  /** Path the interactive AsyncAPI UI is served from. Default `"/asyncapi"`. */
  path?: PathString;
  /** Path the AsyncAPI 3.0 JSON document is served from. Default `"/asyncapi.json"`. */
  jsonPath?: PathString;
  /**
   * Path the AsyncAPI 3.0 YAML document is served from. Default
   * `"/asyncapi.yaml"`. Set to `false` to disable the YAML route.
   */
  yamlPath?: PathString | false;
  /** Page `<title>`. Defaults to the resolved AsyncAPI `info.title`. */
  title?: string;
  /**
   * Named AsyncAPI servers (`{ production: { host, protocol } }`). Defaults to
   * the `openapi.servers` mapping when omitted, else no servers.
   */
  servers?: Record<string, AsyncAPIServer>;
  /**
   * Forwarded as the `config` object to `AsyncApiStandalone.render`. Defaults
   * to showing the sidebar and inline errors.
   */
  configuration?: { [key: string]: ScalarJsonValue | undefined };
  /**
   * Whether the routes mount. Defaults to `"auto"` for the object form (since
   * 1.5.5): skipped in production. Pass `true` to mount in production too —
   * same semantics as {@link DocsRouteOptions.enabled}.
   */
  enabled?: boolean | "auto";
  /**
   * Tags attached to the auto-mounted operations in the generated OpenAPI
   * spec. Default: `["AsyncAPI"]`. Pass an empty array to omit tags.
   */
  tags?: string[];
  /** Override the Content-Security-Policy applied to the UI HTML response. */
  csp?: DocsContentSecurityPolicyOptions;
  /**
   * Override the UI asset URLs and pin SRI hashes (see {@link DocsAssetOptions}).
   * The relevant fields are `asyncapiScriptUrl` / `asyncapiScriptIntegrity` /
   * `asyncapiStyleUrl` / `asyncapiStyleIntegrity`.
   */
  assets?: DocsAssetOptions;
}

/** Information passed to {@link App.onPluginInstalled} listeners. */
export interface PluginInstalledEvent {
  /** Name of the plugin (only set when registered with `{ name, register }`). */
  name?: string;
  /** Effective mount prefix after parent/group prefixes are applied. */
  prefix: string;
}

/**
 * Lifecycle-hook contribution declared by a plugin.
 * Combined with `before` / `after` ordering hints so security middleware
 * order is deterministic regardless of plugin-registration order.
 *
 * @since 0.24.0
 */
export interface PluginExtension {
  /** Unique extension name. Referenced by `before` / `after` on siblings. */
  name: string;
  /** Lifecycle event the handler attaches to. */
  event:
  | "onRequest"
  | "preBody"
  | "beforeHandle"
  | "afterHandle"
  | "onSend"
  | "onError";
  /** Hook handler. The shape mirrors the matching {@link Hooks} entry. */
  handler: (...args: any[]) => any;
  /** Extension names this one must run before. */
  before?: readonly string[];
  /** Extension names this one must run after. */
  after?: readonly string[];
  /**
   * Names of response headers this extension mutates. When two
   * extensions declare an overlapping `responseHeaders` entry without
   * declaring an explicit `before` / `after` relationship between them,
   * {@link topoSortExtensions} refuses-at-registration with a structured
   * error — the resulting header value would otherwise depend on the
   * non-deterministic registration order of the plugins.
   *
   * @since 0.32.0
   */
  responseHeaders?: readonly string[];
}

/** Information passed to {@link App.onShutdown} listeners. */
export interface ShutdownEvent {
  /** Optional human-readable reason supplied to `app.shutdown(_, reason)`. */
  reason?: string;
  /** Drain timeout (ms) the shutdown will use after listeners finish. */
  timeoutMs: number;
}

/**
 * Configuration accepted by {@link App.healthcheck} and
 * {@link App.readinesscheck}. All fields are optional.
 *
 * @since 0.18.0
 */
export interface HealthRouteOptions {
  /** Override the default path (`/healthz` or `/readyz`). */
  path?: PathString;
  /**
   * Require `Authorization: Bearer <token>` on the probe request. Compared
   * via {@link timingSafeEqual}. When set in production with
   * `secureDefaults: true`, no further opt-in is required.
   */
  token?: string;
  /**
   * Per-IP fixed-window rate limit. Defaults to `{ limit: 60, windowMs:
   * 60_000 }` (in-memory, per-process). Pass `false` to disable.
   */
  rateLimit?: { limit?: number; windowMs?: number } | false;
  /**
   * Acknowledge that the probe is intentionally reachable without
   * credentials in production. Required when `secureDefaults` is on and
   * `token` is omitted; otherwise registration throws.
   */
  acknowledgeUnauthenticated?: boolean;
}

/**
 * One dependency check run by {@link App.readinesscheck}, such as a
 * database ping. It receives an `AbortSignal` that aborts when the check
 * exceeds {@link ReadinessCheckOptions.checkTimeoutMs}; forward it to the
 * driver call so a hung dependency stops consuming a connection.
 *
 * The check passes when it returns (or resolves to) anything other than
 * `false`. It fails when it returns `false`, throws, rejects, or times out.
 *
 * @since 1.13.0
 */
export type ReadinessCheck = (signal: AbortSignal) => unknown;

/**
 * Configuration accepted by {@link App.readinesscheck}: the shared probe
 * options plus optional dependency checks.
 *
 * @since 1.13.0
 */
export interface ReadinessCheckOptions extends HealthRouteOptions {
  /**
   * Named dependency checks, run concurrently on every probe after the
   * draining and plugin checks pass. Any failing check makes the probe
   * answer `503`. Names must match `[A-Za-z0-9_.-]{1,64}`. Which check
   * failed, and why, is logged server-side (`readiness.check_failed`) and
   * never included in the response.
   */
  checks?: Readonly<Record<string, ReadinessCheck>>;
  /**
   * Per-check time limit in milliseconds, between 1 and 60000. A check
   * still running at the limit is aborted and counts as failed.
   *
   * @defaultValue 2000
   */
  checkTimeoutMs?: number;
}

const READINESS_CHECK_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

type HealthRouteResult =
  | { status: 200; body: { status: string }; headers?: Record<string, string> }
  | { status: 503; body: { status: string }; headers?: Record<string, string> };

/** Validate and freeze `readinesscheck({ checks })` at registration time. */
function validateReadinessChecks(
  checks: ReadinessCheckOptions["checks"],
): ReadonlyArray<readonly [string, ReadinessCheck]> {
  if (checks === undefined) return [];
  if (checks === null || typeof checks !== "object" || Array.isArray(checks)) {
    throw new Error("readinesscheck(): checks must be an object of named check functions.");
  }
  const out: Array<readonly [string, ReadinessCheck]> = [];
  for (const name of Object.keys(checks)) {
    if (!READINESS_CHECK_NAME_RE.test(name) || isForbiddenObjectKey(name)) {
      throw new Error(
        `readinesscheck(): check name "${name.slice(0, 64)}" must match [A-Za-z0-9_.-]{1,64}.`,
      );
    }
    const check = checks[name];
    if (typeof check !== "function") {
      throw new Error(`readinesscheck(): check "${name}" must be a function.`);
    }
    out.push([name, check] as const);
  }
  return out;
}
const READINESS_CHECK_TIMED_OUT: unique symbol = Symbol("daloyjs.readiness.timeout");

/**
 * Configuration accepted by {@link App.metrics}. Every field is optional.
 *
 * The `/metrics` route inherits the same hardened posture as
 * {@link App.healthcheck}: an optional `Authorization: Bearer <token>`
 * compared via {@link timingSafeEqual}, a per-IP fixed-window rate limit,
 * and a refuse-to-boot guard that blocks an unauthenticated scrape endpoint
 * in production (metrics leak internal route names, latency, and request
 * volume) unless a token is set or {@link MetricsRouteOptions.acknowledgeUnauthenticated}
 * is `true`.
 *
 * @since 0.37.0
 */
export interface MetricsRouteOptions {
  /** Override the default path (`/metrics`). */
  path?: PathString;
  /**
   * Require `Authorization: Bearer <token>` on the scrape request, compared
   * via {@link timingSafeEqual}. When set in production with
   * `secureDefaults: true`, no further opt-in is required.
   */
  token?: string;
  /**
   * Per-IP fixed-window rate limit. Defaults to `{ limit: 60, windowMs:
   * 60_000 }` (in-memory, per-process). Pass `false` to disable.
   */
  rateLimit?: { limit?: number; windowMs?: number } | false;
  /**
   * Acknowledge that the scrape endpoint is intentionally reachable without
   * credentials in production. Required when `secureDefaults` is on and
   * `token` is omitted; otherwise registration throws.
   */
  acknowledgeUnauthenticated?: boolean;
  /**
   * Registry the RED metrics are recorded into and rendered from. Defaults
   * to a fresh {@link MetricsRegistry}. Pass your own to register custom
   * application metrics alongside the built-in HTTP series.
   */
  registry?: MetricsRegistry;
  /**
   * Resolve the low-cardinality `route` label. When omitted, the matched
   * route template (`ctx.routePath`, e.g. `/books/:id`) is used. Forwarded
   * to {@link httpMetrics}.
   */
  route?: HttpMetricsOptions["route"];
  /**
   * Maximum distinct values for the pathname fallback `route` label (no
   * template on the context). Forwarded to {@link httpMetrics}. Default
   * `100`.
   */
  maxRouteCardinality?: number;
  /** Latency histogram buckets, in seconds. Forwarded to {@link httpMetrics}. */
  buckets?: readonly number[];
  /**
   * Skip RED instrumentation for matching request paths, in addition to the
   * scrape path itself (always excluded). Forwarded to {@link httpMetrics}.
   */
  exclude?: (path: string) => boolean;
}

/**
 * Configuration accepted by {@link App.cspReportRoute}. Every field is
 * optional.
 *
 * @since 0.20.0
 */
export interface CspReportRouteOptions {
  /** Override the default path (`"/__csp-report"`). */
  path?: PathString;
  /**
   * Per-IP fixed-window rate limit. Defaults to
   * `{ limit: 60, windowMs: 60_000 }` (in-memory, per-process). Pass
   * `false` to disable.
   */
  rateLimit?: { limit?: number; windowMs?: number } | false;
  /**
   * Maximum accepted request body size, in bytes. Default `8192`. Larger
   * bodies are rejected with `413`. Hard upper bound is 65536 bytes —
   * CSP / Reporting API reports are small; a cap above 64 KiB
   * is rejected at construction time as a DoS-via-report-flood defense.
   */
  maxBodyBytes?: number;
  /**
   * Custom sink for parsed reports. Receives the parsed JSON body plus the
   * source IP (or `null` when unknown). Defaults to logging at `warn`
   * through the pluggable logger so violations show up in standard
   * dashboards without extra wiring.
   */
  onReport?: (
    report: unknown,
    ctx: { ip: string | null; userAgent: string | null },
  ) => void | Promise<void>;
  /**
   * When `false` (the default in production), the default logger
   * sink omits the parsed report body and logs only `{ ip, userAgent }`.
   * CSP reports include the URL that violated CSP, which may contain PII
   * (e.g. a session-id query parameter on a navigation that triggered the
   * report). Opt in only when the operator has reviewed their logging
   * pipeline. Ignored when `onReport` is supplied — custom sinks own their
   * own redaction policy.
   *
   * @since 0.30.0
   */
  logCspReportBodies?: boolean;
}

/**
 * Lightweight introspection record produced by {@link App.introspect}. Useful
 * for tooling (dead-route checks, custom dashboards) that needs to enumerate
 * the registered surface without parsing the OpenAPI document.
 *
 * @since 0.1.0
 */
export interface IntrospectedRoute {
  /** HTTP method the route responds to (e.g. `"GET"`). */
  method: HttpMethod;
  /** Route path pattern as registered, including any group prefix (e.g. `/users/:id`). */
  path: string;
  /** OpenAPI operationId, when declared on the route. */
  operationId?: string;
  /** OpenAPI tags, when declared on the route or inherited from a group. */
  tags?: string[];
  /** One-line OpenAPI summary, when declared. */
  summary?: string;
  /** Longer OpenAPI description, when declared. */
  description?: string;
  /** `true` when the route is marked deprecated in OpenAPI. */
  deprecated?: boolean;
  /** Whether the route declares a request body schema. */
  hasBody: boolean;
  /** Whether the route declares a query-string schema. */
  hasQuery: boolean;
  /** Whether the route declares a path-params schema. */
  hasParams: boolean;
  /** Whether the route declares a request-headers schema. */
  hasHeaders: boolean;
  /** Declared response status codes (e.g. `[200, 404]`). */
  responses: number[];
  /** Security scheme name and required scopes, when the route declares `auth`. */
  auth?: { scheme: string; scopes?: string[] };
  /**
   * Optional AI-friendly metadata declared via `route({ meta: ... })`.
   * Same shape published in OpenAPI as `x-daloy-*` and consumed by
   * `daloy inspect --ai`.
   *
   * @since 0.14.0
   */
  meta?: import("./types.js").RouteMeta;
}

interface CompiledRoute {
  def: RouteDefinition<any, any, any, any>;
  hooks: Hooks;
  /**
   * Fully-merged hook chain (`options.hooks` ⊕ group hooks ⊕ route hooks).
   * Precomputed at registration so the dispatch hot path doesn't allocate
   * closures on every request. Set by {@link App.route}.
   */
  mergedHooks: Hooks;
  /** True when response-finalizer hooks (`onSend` / `onResponse`) are present. */
  hasFinalizeHook: boolean;
  /** CORS origin allowlist predicates captured from group and route-level hooks. */
  corsOriginAllows: CorsOriginAllow[];
  /** CORS origin allowlist predicates from global hooks; precomputed for the dispatch cross-origin check. */
  fullCorsOriginAllows: CorsOriginAllow[];
  /**
   * The route's `cors()` response-header decorator (the last one in its
   * effective chain, matching which policy `beforeHandle` leaves in place),
   * applied before `preBody` so early rejections carry CORS headers.
   * `undefined` when the route has no `cors()`.
   */
  corsDecorate: CorsDecorator | undefined;
  /**
   * The route must not reach its handler (or answer from a cache / replay)
   * unless an authentication hook actually ran and let the request through:
   * it declares `auth:`, is an MCP / A2A endpoint, or `requireAuth` covers it.
   * Presence in the chain is not enough, since `except()` or a permissive
   * `some()` branch can keep the hook from running.
   */
  requiresAuthRun: boolean;
  /**
   * Decorations visible in this route's registration scope, or `undefined`
   * when the scope had none. Captured at registration (like {@link mergedHooks})
   * so plugin-local decorations reach only that plugin's routes instead of
   * leaking through the root app's shared bag — see {@link App.decorate} and
   * {@link App.group}. Referenced (not copied) so decorations added later in
   * the same scope stay visible; each scope owns a distinct bag, so the
   * reference never crosses an encapsulation boundary.
   */
  decorations: Record<string, unknown> | undefined;
  /**
   * Effective request-body cap for this route: `RouteDefinition.bodyLimitBytes`
   * when set, else `AppOptions.bodyLimitBytes`. Resolved and validated once at
   * registration so dispatch reads a number, never an option lookup.
   */
  bodyLimitBytes: number;
  /**
   * Effective request deadline for this route: `RouteDefinition.requestTimeoutMs`
   * when set, else `AppOptions.requestTimeoutMs`. Resolved at registration.
   */
  requestTimeoutMs: number;
}

/**
 * One boot-guard violation reported by {@link App.assertSecureConfig}.
 *
 * @since 1.5.3
 */
export interface SecureConfigIssue {
  /** Which guard fired. */
  code:
  | "shadow-auth"
  | "mcp-unauthenticated"
  | "a2a-unauthenticated"
  | "cache-before-tenancy"
  | "replay-before-budget"
  | "session-without-csrf"
  | "mtls-header-without-proxy";
  /** The first offending route, as `"METHOD /path"`. */
  route: string;
  /** The full refusal message, including how to fix it. */
  message: string;
}

/**
 * One route's `bodyLimitBytes` / `requestTimeoutMs` override, as reported by
 * {@link App.getSecurityPosture} under `routeOverrides` and audited by
 * `daloy doctor`.
 *
 * @since 1.21.0
 */
export interface RouteLimitOverride {
  /** HTTP method of the route. */
  method: HttpMethod;
  /** Full (prefixed) path of the route. */
  path: string;
  /** Route-level body cap in bytes, or `undefined` when the app value applies. */
  bodyLimitBytes: number | undefined;
  /** Route-level deadline in ms, or `undefined` when the app value applies. */
  requestTimeoutMs: number | undefined;
  /** `true` when an authentication hook is in the route's effective hook chain. */
  authenticated: boolean;
}

interface RouteSecurityMarkers {
  method: HttpMethod;
  path: string;
  hasSession: boolean;
  hasCsrf: boolean;
  /** Route's effective hook chain includes an authentication hook (AUTH_HOOK_MARKER). */
  hasAuth: boolean;
  /** Route declares an `auth:` requirement (surfaces in the OpenAPI `security` list). */
  declaresAuth: boolean;
  /** Route-level `bodyLimitBytes` override, or `undefined` when the app value applies. */
  bodyLimitBytes: number | undefined;
  /** Route-level `requestTimeoutMs` override, or `undefined` when the app value applies. */
  requestTimeoutMs: number | undefined;
  /** Route was produced by {@link mcpRoutes} without opting out of the auth boot guard. */
  isMcp: boolean;
  /** Route was produced by `a2aRoutes()` without opting out of the auth boot guard. */
  isA2a: boolean;
  /**
   * Route's effective hook chain runs a `responseCache()` *before* `tenancy()`,
   * so the tenant is not yet in `ctx.state` when the cache key is built and the
   * cache cannot partition on it.
   */
  cacheBeforeTenancy: boolean;
  /**
   * Name of a stored-response middleware (`responseCache()` / `idempotency()`)
   * that runs *before* a request-budget hook (`rateLimit()` /
   * `loginThrottle()`) in the route's effective chain, or `null` when the order
   * is safe.
   *
   * Both sides act from `beforeHandle`. A cache hit or an idempotent replay
   * returns a `Response` from there and ends the hook chain, so the limiter
   * mounted behind it never counts the request — the declared budget becomes
   * infinite for exactly the requests that repeat most.
   */
  replayBeforeBudget: string | null;
}

/**
 * Global-registry symbol stamped by `mcpRoutes()` on the route definitions it
 * produces (unless the caller opts out with `public: true`). Read here — rather
 * than importing from `mcp.ts` — so the MCP module is never pulled into the core
 * `App` bundle. Must match the string used in `mcpRoutes`.
 */
const MCP_ROUTE_MARKER = Symbol.for("daloyjs.mcp.route");
const MCP_APP_PRODUCTION_HOOK = Symbol.for("daloyjs.mcp.appProduction");
/** Same pattern for `a2aRoutes()`; must match the strings in `a2a.ts`. */
const A2A_ROUTE_MARKER = Symbol.for("daloyjs.a2a.route");
const A2A_APP_PRODUCTION_HOOK = Symbol.for("daloyjs.a2a.appProduction");
const APP_BODY_LIMIT_HOOK = Symbol.for("daloyjs.hooks.appBodyLimit");
/** Must match the string used by rateLimit() / loginThrottle() in middleware.ts. */
const APP_BEHIND_PROXY_HOOK = Symbol.for("daloyjs.hooks.appBehindProxy");

/**
 * Registration-time hook key: a hook bundle storing a function here is called
 * with the App's resolved production flag when it is registered, and may throw
 * to refuse a configuration that is only unsafe in production.
 * @internal
 */
const APP_PRODUCTION_HOOK = Symbol.for("daloyjs.hooks.appProduction");

/** Stamped by `session()` when it falls back to its in-memory store. @internal */
const SESSION_MEMORY_STORE_MARKER = Symbol.for("daloyjs.session.memoryStore");

/** Summary a `cors()` bundle stamps on itself (see middleware). @internal */
const CORS_POLICY_MARKER = Symbol.for("daloyjs.cors.policy");
/** Shape stored under {@link CORS_POLICY_MARKER}. @internal */
interface CorsPolicySummary {
  credentials: boolean;
  maxAgeSeconds: number | undefined;
}
/**
 * Read-only accessor for the `cors()` policies registered on an App, used by
 * `daloy doctor`. @internal
 */
export const APP_CORS_POLICIES = Symbol.for("daloyjs.app.corsPolicies");

/**
 * Method key the self-hosted listeners (`serve()` on Node, Bun and Deno) call
 * when they start. It installs the development-only `Host` allowlist
 * (localhost, `*.localhost`, IP literals) unless the App set `allowedHosts` or
 * the environment is not positively development. Global-registry symbol so
 * the adapters never import this module's internals.
 * @internal
 */
export const APP_LISTENER_DEV_HOSTS = Symbol.for("daloyjs.app.listenerDevHosts");

/** IPv4 dotted quad, no leading signs or spaces. */
const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
/** An `allowedHosts` entry: optional leading `.`, then a plain hostname or IP literal. */
const ALLOWED_HOST_ENTRY_RE = /^\.?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/;

/**
 * Lowercased hostname of an absolute URL without building a `URL`: the
 * authority after `://`, minus any port, `[...]` kept for IPv6, trailing `.`
 * dropped. Adapters hand the App WHATWG-normalized URLs, so the authority is
 * already a plain `host[:port]`.
 */
function hostnameOfUrl(url: string): string {
  const start = url.indexOf("://");
  if (start === -1) return "";
  let end = url.length;
  for (let i = start + 3; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c === 47 /* / */ || c === 63 /* ? */ || c === 35 /* # */) {
      end = i;
      break;
    }
  }
  let host = url.slice(start + 3, end);
  // Userinfo, a backslash or an escape in the authority means WHATWG parsing
  // would name a different host than this slice. Fail closed.
  for (let i = 0; i < host.length; i++) {
    const c = host.charCodeAt(i);
    if (c === 64 /* @ */ || c === 92 /* \\ */ || c === 37 /* % */) return "";
  }
  if (host.charCodeAt(0) === 91 /* [ */) {
    const close = host.indexOf("]");
    host = close === -1 ? host : host.slice(0, close + 1);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon !== -1) host = host.slice(0, colon);
  }
  host = host.toLowerCase();
  return host.endsWith(".") ? host.slice(0, -1) : host;
}

/** Development default: loopback names and IP literals only. */
function isDevDefaultHost(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    IPV4_LITERAL_RE.test(host) ||
    host.charCodeAt(0) === 91 /* [ */
  );
}

/**
 * Compile `allowedHosts` into a matcher. Exact entries use a `Set`; entries
 * starting with `.` match that domain and its subdomains.
 * @throws Error for an empty list, `"*"`, or a malformed entry.
 */
function compileAllowedHosts(entries: readonly string[]): (host: string) => boolean {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("app({ allowedHosts }) must be a non-empty array of hostnames; omit it to accept any host.");
  }
  const exact = new Set<string>();
  const suffixes: string[] = [];
  for (const raw of entries) {
    if (typeof raw !== "string") {
      throw new Error("app({ allowedHosts }) entries must be strings.");
    }
    const entry = raw.trim().toLowerCase().replace(/\.$/, "");
    if (entry === "*") {
      throw new Error('app({ allowedHosts }) does not accept "*"; omit the option to accept any host.');
    }
    if (!ALLOWED_HOST_ENTRY_RE.test(entry)) {
      throw new Error(
        `app({ allowedHosts }) entry ${JSON.stringify(raw)} is not a plain hostname. ` +
        `Use "example.com", ".example.com" for the domain and its subdomains, or an IP literal; ` +
        `leave out the scheme and port.`,
      );
    }
    if (entry.startsWith(".")) {
      exact.add(entry.slice(1));
      suffixes.push(entry);
    } else {
      exact.add(entry);
    }
  }
  return (host) => exact.has(host) || suffixes.some((suffix) => host.endsWith(suffix));
}

/**
 * Global-registry symbols stamped by `responseCache()` and `tenancy()` on the
 * `Hooks` bundles they return. Read here — rather than imported from
 * `response-cache.ts` / `tenancy.ts` — so neither module is pulled into the core
 * `App` bundle (which would cost every serverless cold start). Must match the
 * strings used in those modules.
 */
const RESPONSE_CACHE_HOOK_MARKER = Symbol.for("daloyjs.response-cache.hook");
const TENANCY_HOOK_MARKER = Symbol.for("daloyjs.tenancy.hook");
const IDEMPOTENCY_HOOK_MARKER = Symbol.for("daloyjs.idempotency.hook");
const EARLY_REJECTION_MARKER = Symbol.for(
  "daloyjs.middleware.earlyRejectionHooks",
);

interface BootGuardCache {
  checked: boolean;
  error?: Error;
}

/**
 * Spoofable forwarded / client-IP / certificate-identity headers refused by
 * {@link App.assertTrustProxyConfigured} when no proxy posture is declared.
 * Platform-specific client-IP headers are just as spoofable as
 * `X-Forwarded-*` when the app is not actually behind that platform's proxy,
 * and a certificate-identity header is at least as spoofable: a forged XFCC
 * authenticates an arbitrary allow-listed service, not just a forged
 * rate-limit bucket. Module-level so the per-request guard never allocates.
 */
const SPOOFABLE_PROXY_HEADERS = [
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "cf-connecting-ip",
  "fly-client-ip",
  "true-client-ip",
  "x-forwarded-client-cert",
] as const;

/**
 * Boot-guard codes that refuse to boot even when the environment is
 * indeterminate (no `env`/`production`/`NODE_ENV` signal, e.g. edge
 * runtimes). Membership is limited to violations that produce a silent
 * identity or data-isolation breach a log warning cannot undo; every other
 * guard stays warn-only in the indeterminate branch so CI/staging surfaces
 * keep iterating.
 */
const FAIL_CLOSED_WHEN_INDETERMINATE: ReadonlySet<SecureConfigIssue["code"]> = new Set([
  "cache-before-tenancy",
  "mtls-header-without-proxy",
]);

/**
 * Apply a topology-aware security preset on top of caller-supplied
 * options. Returns a new options object where preset defaults fill in
 * any field the caller left `undefined`; explicit caller values always
 * win. Pure / no side effects — the boot audit log is emitted
 * separately by {@link App.logSecurityPresetIfApplied} so this helper is
 * safe to call from `new App({ preset: ... })` in test setups.
 *
 * The `"internal-service"` preset turns off:
 *  - `secureHeaders` auto-install (browser-only headers)
 *  - `corsCrossOriginGuard` (no browser Origin to guard against)
 *  - `csrf` (set to `"off"` — service-to-service callers aren't browsers)
 *  - `trustProxy` (set to `false` — explicitly ignore `X-Forwarded-*`
 *    and silence the unconfigured-proxy 500 guard; the immediate peer
 *    inside the mesh *is* the caller)
 *
 * Everything else (body limits, request timeouts, JWT allowlist,
 * `crashOnUnhandledRejection`, weak-secret refuse-to-boot, cors-wildcard
 * refuse-to-boot, anonymous stateful plugin refuse-to-boot,
 * `stripServerHeaders`, RFC 9457 prod redaction, schema strictness,
 * `fetchGuard`, parser safety) stays at its standard secure-by-default
 * value.
 *
 * @internal
 */
function applySecurityPreset(options: AppOptions): AppOptions {
  if (options.preset !== "internal-service") return options;
  const out: AppOptions = { ...options };
  if (out.secureHeaders === undefined) out.secureHeaders = false;
  if (out.corsCrossOriginGuard === undefined) out.corsCrossOriginGuard = false;
  if (out.csrf === undefined) out.csrf = "off";
  if (out.trustProxy === undefined && out.behindProxy === undefined) {
    out.trustProxy = false;
  }
  return out;
}

const DEFAULTS = {
  bodyLimitBytes: 1024 * 1024,
  requestTimeoutMs: 30_000,
  maxHeaderCount: DEFAULT_MAX_HEADER_COUNT,
  jsonMaxKeys: 10_000,
  jsonMaxDepth: 50,
  validateResponses: true,
};

const TEXT_ENCODER = new TextEncoder();

/**
 * Validate a numeric App limit: `undefined` takes the default, anything else
 * must be a finite non-negative safe integer. Refused in every environment,
 * because a NaN / Infinity / negative limit silently disables the guard.
 * @throws Error naming the option and the rejected value.
 */
function numericOption(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    const shown = typeof value === "number" ? String(value) : JSON.stringify(value) ?? typeof value;
    throw new Error(
      `app({ ${name} }) must be a finite, non-negative integer; got ${shown}. ` +
      `A value read from an unset environment variable (Number(undefined) is NaN) ` +
      `would otherwise disable this limit. Omit the option to use the default.`,
    );
  }
  return value;
}

/**
 * Resolve a per-route numeric limit (`bodyLimitBytes` / `requestTimeoutMs`)
 * against the app-wide value, with the same validation as {@link numericOption}
 * so a `NaN` from an unset environment variable cannot disable the limit on
 * one route either.
 *
 * @throws Error when the override is not a finite, non-negative integer.
 */
function routeNumericOption(
  name: string,
  value: unknown,
  fallback: number,
  method: string,
  path: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    const shown = typeof value === "number" ? String(value) : JSON.stringify(value) ?? typeof value;
    throw new Error(
      `app.route(): ${name} on ${method} ${path} must be a finite, non-negative integer; got ${shown}. ` +
      `Omit the field to inherit app({ ${name} }).`,
    );
  }
  return value;
}

/** Default `X-Powered-By` value for `poweredBy: true`; deliberately versionless. */
const POWERED_BY_DEFAULT = "DaloyJS";
/** Printable ASCII, no leading/trailing space, max 128 chars: no CR/LF injection. */
const POWERED_BY_VALUE = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/;

/**
 * Resolve {@link AppOptions.poweredBy} + `stripServerHeaders` into the
 * finalizer's fingerprint mode (`false` | `true` | header value).
 * @throws Error for a non-boolean/non-string, an unsafe header value, or
 *   `poweredBy` combined with `stripServerHeaders: false`.
 */
function fingerprintOption(poweredBy: unknown, strip: boolean): boolean | string {
  if (poweredBy === undefined || poweredBy === false) return strip;
  const value = poweredBy === true ? POWERED_BY_DEFAULT : poweredBy;
  if (typeof value !== "string" || !POWERED_BY_VALUE.test(value)) {
    throw new Error(
      `app({ poweredBy }) must be true or 1-128 printable ASCII characters ` +
      `without leading/trailing spaces; got ${JSON.stringify(value) ?? typeof value}.`,
    );
  }
  if (!strip) {
    throw new Error(
      "app({ poweredBy }) cannot be combined with stripServerHeaders: false. " +
      "With stripping off, nothing removes X-Powered-By, so set it in an onSend hook instead.",
    );
  }
  return value;
}

/**
 * Validate {@link AppOptions.requestTimeoutStatus}: `undefined` takes `408`.
 * @throws Error for any value other than `408`, `503`, or `504`.
 */
function timeoutStatusOption(value: unknown): RequestTimeoutStatus {
  if (value === undefined) return 408;
  if (value === 408 || value === 503 || value === 504) return value;
  const shown = typeof value === "number" ? String(value) : JSON.stringify(value) ?? typeof value;
  throw new Error(`app({ requestTimeoutStatus }) must be 408, 503, or 504; got ${shown}.`);
}

/**
 * Internal Symbol used to stash the raw Uint8Array (or null) body on a
 * `Response` produced by {@link serializeResult}. Adapters that want to
 * avoid the cost of `await response.arrayBuffer()` for buffer-backed
 * responses can read this property and write the bytes directly. The
 * Symbol is intentionally module-private (not exported) to keep this an
 * implementation detail — userland code should never depend on it.
 */
export const DALOY_RAW_BODY = Symbol.for("daloyjs.response.rawBody");

/**
 * Internal Symbol used by adapters to stash a pre-buffered request body on
 * the `Request` instance. When set, {@link readBodyLimited} skips the
 * `ReadableStream` reader loop and returns the cached bytes directly after
 * re-checking them against the caller-supplied limit. Adapters MUST only
 * attach bytes they have already validated against the configured
 * {@link AppOptions.bodyLimitBytes}; the limit re-check in
 * `readBodyLimited` is defense-in-depth, not the primary cap. Module-public
 * so first-party adapters can opt in; not part of the userland API surface.
 */
export const DALOY_REQUEST_RAW_BODY = Symbol.for("daloyjs.request.rawBody");

/**
 * Internal Symbol under which dispatch records a route's own `bodyLimitBytes`
 * on the `Request` when it differs from the app value, so hooks that read raw
 * bytes themselves (`idempotency()`'s fingerprint) can bound their read by the
 * limit the framework applies to that route. Absent on routes that inherit
 * the app limit. Not part of the userland API surface.
 *
 * @since 1.21.0
 */
export const DALOY_REQUEST_BODY_LIMIT: unique symbol = Symbol.for(
  "daloyjs.request.bodyLimit",
);

/** Live limit shared by a request's body-cap wrap; see {@link capRequestBody}. */
interface BodyCapState {
  limit: number;
  /** Lazily initialized branch, retained after clone tees the counted stream. */
  stream?: ReadableStream<Uint8Array> | null;
}

/** Module-private key under which {@link capRequestBody} keeps its {@link BodyCapState}. */
const DALOY_REQUEST_BODY_CAP: unique symbol = Symbol("daloyjs.request.bodyCap");

/**
 * Internal Symbol an adapter sets (on its request shim) to expose the request's
 * abort hook: a `(reason: unknown) => void` that aborts the `AbortController`
 * backing `request.signal`. The core invokes it when a request exceeds
 * {@link AppOptions.requestTimeoutMs} so a handler that forwarded
 * `ctx.request.signal` to downstream I/O (`fetch`, a DB driver) sees those
 * calls cancel — cooperative teardown, since single-threaded JS cannot preempt
 * a running handler.
 *
 * The hook is invoked as a method on the request (`this` stays bound to the
 * shim) so it can reach the shim's private controller. Absent on runtimes
 * whose `Request.signal` is managed by the platform (Bun / Deno / Workers) and
 * on direct `app.fetch()` callers, where {@link abortRequest} is a safe no-op
 * and the timeout still resolves as a `408`. Module-public so first-party
 * adapters can opt in; not part of the userland API surface.
 */
export const DALOY_REQUEST_ABORT: unique symbol = Symbol.for(
  "daloyjs.request.abort",
);

/**
 * Internal Symbol an adapter may set to a callback that the framework invokes
 * immediately before it reads the request body — and only once it has decided
 * the body is both wanted and within {@link AppOptions.bodyLimitBytes}.
 *
 * It exists for `Expect: 100-continue`. Node answers the interim `100` to
 * anyone who asks, which solicits a body the framework may be about to refuse:
 * a route with a body schema and a declared `Content-Length` over the limit is
 * rejected before a byte is read, so the `100` invited megabytes that could
 * only be discarded. The adapter defers its `writeContinue()` into this hook so
 * the invitation tracks the framework's own decision.
 *
 * The framework's read decision has to be the trigger, because it is the only
 * thing that makes the outcome independent of the `Expect` header. `Expect` is
 * a hint about *when* to send the body (RFC 9110 §10.1.1); refusing at header
 * time against `bodyLimitBytes` instead looks equivalent but is not, since that
 * limit is only applied where a body is parsed — a route declaring no body
 * schema never applies it, so the same request answered `413` with `Expect` and
 * `200` without.
 *
 * Adapter-facing only; userland code should not depend on it.
 *
 * @since 1.0.0-rc.9
 */
export const DALOY_REQUEST_BODY_SOLICIT: unique symbol = Symbol.for(
  "daloyjs.request.bodySolicit",
);

/**
 * Internal Symbol set by handlers/serializers to attach a raw stream
 * (Node `Readable` or Web `ReadableStream`) to a `Response`. The Node
 * adapter pipes the stream straight to the socket, skipping the
 * Web-stream reader bridge. Module-public so first-party adapters can
 * opt in; userland code should not depend on it.
 */
export const DALOY_RAW_STREAM = Symbol.for("daloyjs.response.rawStream");

/**
 * Internal Symbol an adapter sets (once, on its request shim's prototype) to
 * declare: "the object that ultimately consumes this request's `Response`
 * only reads `status` / `headers` / {@link DALOY_RAW_BODY} — it never needs a
 * branded WHATWG `Response`". When present on the incoming request,
 * {@link serializeResult} may return a {@link LightResponse} and skip the
 * ~2µs undici `Response` construction per request. Requests without the
 * marker (Bun / Deno / Workers adapters, tests, direct `app.fetch()` callers)
 * always get a real `Response`, so the public contract is unchanged.
 */
export const DALOY_LIGHT_RESPONSE_OK = Symbol.for("daloyjs.response.lightOk");

/**
 * Minimal `Response` stand-in returned on the Node-adapter hot path (gated by
 * {@link DALOY_LIGHT_RESPONSE_OK}). Carries `status` + a real `Headers`
 * instance + the raw body bytes via {@link DALOY_RAW_BODY}; every other
 * WHATWG surface (body streams, `json()`, `clone()`, …) delegates to a
 * lazily-materialized real `Response`, so hook code that inspects the
 * response body still behaves exactly as before — it just pays the
 * construction cost only when it actually does so. `instanceof Response`
 * holds via prototype re-rooting; all overridden accessors below shadow
 * undici's brand-checked ones.
 */
class LightResponse {
  #status: number;
  #headers: Headers;
  #rawBody: Uint8Array | null;
  #real: Response | undefined;

  constructor(status: number, headers: Headers, rawBody: Uint8Array | null) {
    this.#status = status;
    this.#headers = headers;
    this.#rawBody = rawBody;
    (this as unknown as Record<symbol, unknown>)[DALOY_RAW_BODY] = rawBody;
  }

  /** Build (once) and return an equivalent real `Response` for rare surfaces. */
  #materialize(): Response {
    return (this.#real ??= new Response(this.#rawBody as BodyInit | null, {
      status: this.#status,
      headers: this.#headers,
    }));
  }

  get status(): number {
    return this.#status;
  }
  get headers(): Headers {
    return this.#headers;
  }
  get ok(): boolean {
    return this.#status >= 200 && this.#status <= 299;
  }
  // Spec constants for a synthesized (non-network) Response.
  get statusText(): string {
    return "";
  }
  get type(): ResponseType {
    return "default";
  }
  get url(): string {
    return "";
  }
  get redirected(): boolean {
    return false;
  }
  get body(): ReadableStream<Uint8Array> | null {
    return this.#materialize().body;
  }
  get bodyUsed(): boolean {
    return this.#real !== undefined ? this.#real.bodyUsed : false;
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#materialize().arrayBuffer();
  }
  blob(): Promise<Blob> {
    return this.#materialize().blob();
  }
  bytes(): Promise<Uint8Array> {
    return this.#materialize().bytes();
  }
  formData(): Promise<FormData> {
    return this.#materialize().formData();
  }
  json(): Promise<unknown> {
    return this.#materialize().json();
  }
  text(): Promise<string> {
    return this.#materialize().text();
  }
  clone(): Response {
    return this.#materialize().clone();
  }
}
// `instanceof Response` must hold for hook code and adapter checks. Every
// own getter/method above shadows undici's brand-checked accessors.
Object.setPrototypeOf(LightResponse.prototype, Response.prototype);

/**
 * Contract-first HTTP application.
 *
 * `App` is the top-level entry point: register {@link RouteDefinition routes}
 * with {@link App.route}, layer cross-cutting behavior with
 * {@link App.use}/{@link App.register}, then expose the application to a
 * runtime via {@link App.fetch} (Web standard) or one of the adapter subpaths
 * such as `@daloyjs/core/node`, `@daloyjs/core/cloudflare`, or
 * `@daloyjs/core/lambda`.
 *
 * The same `App` instance powers:
 *
 *  - request routing (`Router` under the hood)
 *  - request/response validation against Standard-Schema validators
 *  - OpenAPI 3.1 generation (`generateOpenAPI(app)`)
 *  - typed in-process client (`createClient(app)`) and generated SDK
 *  - graceful shutdown and lifecycle observability
 *
 * `App` is **runtime-agnostic**: the same instance runs on Node, Bun, Deno,
 * Cloudflare Workers, Vercel, AWS Lambda, and Fastly Compute via the
 * dedicated adapters.
 *
 * @example
 * ```ts
 * import { App, secureHeaders } from "@daloyjs/core";
 * import { z } from "zod";
 *
 * const app = new App({ title: "Books API", version: "1.0.0" });
 *
 * app.use(secureHeaders());
 *
 * app.get(
 *   "/books/:id",
 *   {
 *     operationId: "getBook",
 *     request: { params: z.object({ id: z.uuid() }) },
 *     responses: {
 *       200: { description: "OK", body: z.object({ id: z.string(), title: z.string() }) },
 *     },
 *   },
 *   ({ params }) => ({ status: 200, body: { id: params.id, title: "Dune" } }),
 * );
 *
 * // Node:
 * import { serve } from "@daloyjs/core/node";
 * serve(app, { port: 3000 });
 * ```
 *
/**
 * Append a freshly-registered route to an `App`'s accumulated route tuple.
 *
 * A newly-constructed `App` starts with the permissive default
 * `readonly RouteDefinition<any, any, any, any>[]` so that bare `App`
 * annotations (e.g. `serve(app: App)`) accept any instance. The first
 * {@link App.route} call resets that wide default to a clean single-element
 * tuple, so the typed client (`createClient(app)`) is keyed only by the
 * routes the caller actually registered; subsequent calls append precisely.
 *
 * @typeParam Routes - The current accumulated route tuple.
 * @typeParam R - The route definition being registered.
 */
type AppendRoute<
  Routes extends readonly RouteDefinition<any, any, any, any>[],
  R extends RouteDefinition<any, any, any, any>,
> = readonly RouteDefinition<any, any, any, any>[] extends Routes
  ? readonly [R]
  : readonly [...Routes, R];

/** Append a literal tuple of route contracts to an App's accumulated routes. */
type AppendRoutes<
  Routes extends readonly RouteDefinition<any, any, any, any>[],
  Added extends readonly RouteDefinition<any, any, any, any>[],
> = readonly RouteDefinition<any, any, any, any>[] extends Routes
  ? Added
  : readonly [...Routes, ...Added];

// Type-level mirror of `inferOperationId()`'s word capitalization. The head of
// a `-` split may itself still contain `_` separators (e.g. "legacy_admin-tools"),
// so it must recurse through PascalWords rather than a bare Capitalize —
// otherwise the typed client's key would diverge from the runtime operation id.
type PascalWords<S extends string> = S extends `${infer Head}-${infer Tail}`
  ? `${PascalWords<Head>}${PascalWords<Tail>}`
  : S extends `${infer Head}_${infer Tail}`
  ? `${Capitalize<Head>}${PascalWords<Tail>}`
  : Capitalize<S>;

type OperationSegment<S extends string> = S extends `:${infer Param}`
  ? `By${PascalWords<Param>}`
  : PascalWords<S>;

type OperationPathTail<P extends string> =
  P extends `${infer Segment}/${infer Rest}`
  ? `${OperationSegment<Segment>}${OperationPathTail<Rest>}`
  : OperationSegment<P>;

type AutoOperationId<
  M extends HttpMethod,
  P extends PathString,
> = `${Lowercase<M>}${P extends "/" ? "Root" : P extends `/${infer Tail}` ? OperationPathTail<Tail> : never}`;

type ShorthandOptions<
  P extends PathString,
  M extends HttpMethod,
  Req extends RequestSchemas | undefined,
  Res extends ResponsesMap,
  Op extends string | undefined,
> = Omit<
  RouteDefinition<P, M, Req, Res>,
  "method" | "path" | "operationId" | "handler"
> & {
  operationId?: Op;
};

type ShorthandRoute<
  P extends PathString,
  M extends HttpMethod,
  Req extends RequestSchemas | undefined,
  Res extends ResponsesMap,
  Op extends string | undefined,
> = RouteDefinition<P, M, Req, Res> & {
  operationId: Op extends string ? Op : AutoOperationId<M, P>;
};

/**
 * The DaloyJS application: a contract-first router plus a web-standard
 * `fetch(Request): Promise<Response>` handler that runs unchanged on Node,
 * Bun, Deno, Cloudflare Workers, and Vercel via the adapters.
 *
 * Routes registered with {@link App.route} are validated against their
 * declared schemas on the way in and out, accumulate in the typed
 * {@link App.routes} tuple (powering OpenAPI generation and the typed
 * client), and are served with secure defaults: body limits, request
 * timeouts, security headers, and prod-mode error redaction.
 *
 * @typeParam Routes - Compile-time tuple of registered route definitions,
 * grown by each {@link App.route} call.
 * @since 0.1.0
 */
export class App<
  Routes extends readonly RouteDefinition<any, any, any, any>[] =
  readonly RouteDefinition<any, any, any, any>[],
> {
  /**
   * Resolved constructor options. The security-relevant trio is always
   * populated: `validateResponses` (default `true`), `bodyLimitBytes`
   * (default 1 MiB), and `requestTimeoutMs` (default 30_000 ms).
   */
  readonly options: Required<
    Pick<
      AppOptions,
      "validateResponses" | "bodyLimitBytes" | "requestTimeoutMs"
    >
  > &
    AppOptions;
  /**
   * Resolved fingerprint mode handed to the finalizers: `false` leaves
   * headers alone, `true` strips `Server`/`X-Powered-By`, a string strips
   * then stamps it as `X-Powered-By` (the `poweredBy` opt-in).
   */
  private readonly fingerprint: boolean | string;
  /** Structured logger for the app. Defaults to a JSON-lines console logger; override via `options.logger`. */
  readonly log: Logger;
  /**
   * OTLP telemetry wiring created by the `telemetry` option; `undefined` when
   * the option is off. Exposed for tests and advanced flushing.
   *
   * @since 1.2.0
   */
  readonly telemetry?: AppTelemetry;
  /**
   * Public registry: enables OpenAPI gen, typed-client gen, dead-route detection.
   *
   * Statically the property is typed as the `Routes` tuple so that
   * {@link App.route} can accumulate each registered route's literal
   * `operationId`, request, and response types. The typed client
   * (`createClient(app)`) reads this tuple to derive a precisely-typed method
   * per route. At runtime it is an ordinary growable array — the tuple typing
   * is a compile-time view only.
   */
  readonly routes: Routes = [] as unknown as Routes;

  private router = new Router<CompiledRoute>();
  /**
   * Memoized result of `isProduction()`. The inputs (`options.env`,
   * `options.production`, `process.env.NODE_ENV`) cannot change between
   * the moment a route is dispatched and the moment its error is rendered,
   * so reading `process.env.NODE_ENV` on every error response is wasted
   * work in the hot path. Computed lazily on first read.
   */
  private _productionCache: boolean | undefined;
  /** Memoized result of `redactsErrorDetail()`; same inputs as `_productionCache`. */
  private _redactDetailCache: boolean | undefined;
  /**
   * `Host` allowlist checked before routing: from `allowedHosts`, or the
   * development default a listener installs. `undefined` accepts any host.
   */
  private hostMatcher: ((host: string) => boolean) | undefined;
  /**
   * One-entry memo for {@link hostAllowed}: nearly every request to an app
   * carries the same authority, so the raw `host[:port]` string is compared
   * before any parsing. Holds the verdict for denied hosts too.
   */
  private lastHostAuthority = "";
  private lastHostVerdict = false;
  /** The in-memory session store warning is logged once per App. */
  private memorySessionWarned = false;
  /** Routes already warned about an auth hook that did not run (non-production). */
  private unenforcedAuthWarned = new Set<string>();
  /** `cors()` policies seen at registration, for `daloy doctor`. */
  private corsPolicies: CorsPolicySummary[] = [];
  /** @internal Registered `cors()` policy summaries (see {@link APP_CORS_POLICIES}). */
  get [APP_CORS_POLICIES](): readonly CorsPolicySummary[] {
    return this.corsPolicies;
  }
  /** Boot-guard warnings already logged for an indeterminate environment. */
  private indeterminateGuardWarnings = new Set<string>();
  /** WebSocket route registry. Adapters look up handlers via `app.webSocketRoutes.find()`. */
  readonly webSocketRoutes: WebSocketRegistry = new WebSocketRegistry();
  private prefix = "";
  private groupHooks: Hooks[] = [];
  private groupTags: string[] = [];
  private groupAuth?: RouteDefinition["auth"];
  /** Effective security markers for each registered route hook chain. */
  private routeSecurityMarkers: RouteSecurityMarkers[] = [];
  /** Decorator bag merged into ctx.state on every request. */
  private decorations: Record<string, unknown> = {};
  /**
   * Count of own keys on {@link decorations}. Tracked alongside the bag so the
   * dispatch hot path can take a `count === 0` fast path and skip the
   * `Object.assign` spread on the common case (no `app.decorate()` calls).
   * Updated only when {@link decorate} mutates the bag.
   */
  private decorationsCount: number = 0;
  /**
   * True once a route was registered on this scope while it had no
   * decorations. Such a route captured `undefined` instead of the bag, so a
   * later first `decorate()` here would never reach it; {@link decorate}
   * refuses that case instead of failing silently.
   */
  private routesCapturedNoDecorations = false;
  private installedPlugins = new Set<string>();
  private closeHooks: Array<() => void | Promise<void>> = [];
  private closeHooksRun = false;
  /**
   * Lazily-created in-process scheduler backing {@link App.cron}. Started on
   * the first `cron()` call and stopped from an `onClose` hook so its lifecycle
   * is tied to graceful shutdown.
   */
  private scheduler?: Scheduler;
  /**
   * Job queue / worker attached by {@link App.useJobs}. Both stay `undefined`
   * unless the app opts in — serverless isolates must never start a poll
   * loop implicitly.
   */
  private jobQueue?: JobQueue;
  private jobWorkerRef?: JobWorker;
  /** Idle-connection close hooks (adapter-registered, sync). */
  private idleConnectionCloseHooks: Array<() => void> = [];
  private pluginInstalledListeners: Array<
    (info: PluginInstalledEvent) => void | Promise<void>
  > = [];
  private shutdownListeners: Array<
    (info: ShutdownEvent) => void | Promise<void>
  > = [];
  private shutdownListenersRun = false;
  private pendingPlugins = new Set<Promise<unknown>>();
  private pluginBootError: { failed: boolean; error: unknown } = {
    failed: false,
    error: undefined,
  };
  /** In-flight request count for graceful shutdown. */
  private inflight = 0;
  private draining = false;
  /**
   * CORS origin allowlist predicates from the currently active group-level
   * hooks. Used for unmatched routes; matched routes use the snapshot stored
   * on their compiled route so later `app.use(cors(...))` calls do not
   * retroactively loosen earlier routes.
   */
  private corsOriginAllows: CorsOriginAllow[] = [];

  /**
   * Whether the once-only session + CSRF + state-changing-route boot
   * guard has run. The check is deferred to first request
   * because route registration and `app.use(csrf(...))` can happen in any
   * order after construction; doing it on first `fetch()` is the latest
   * point we still get a 500 before any handler ever runs.
   */
  private bootGuard: BootGuardCache = { checked: false };

  /**
   * Header names that registered `clientCertAuth({ header })` middleware
   * reads certificate identity from, reported via the
   * {@link CLIENT_CERT_HEADER_MODE} marker at registration. Empty when no
   * header-mode mTLS is in use. Feeds the `mtls-header-without-proxy` boot
   * guard and the per-request spoofable-header refusal.
   */
  private clientCertHeaderModeNames = new Set<string>();

  /**
   * Latched marker stamped after the framework has reported the first
   * unconfigured-proxy request. Logged once at `warn` level so production
   * dashboards see the misconfiguration without flooding on every retry.
   */
  private trustProxyWarned = false;

  /**
   * One-shot guard for the development-mode warning about `2xx` responses
   * that declare no body schema (OWASP API3 output filtering is absent
   * there). Flipped on the first {@link App.fetch} so all routes are
   * registered by the time the scan runs, and so the scan never repeats on
   * the hot path.
   */
  private responseBodySchemaAuditDone = false;

  /**
  * Cached merge of `options.hooks` and secure-header response hooks. Used on the cold 404/405 path
   * and as the baseline for cross-origin guard decisions when no route
   * matches.
   */
  private _globalHooksCache: Hooks | undefined;
  private _globalCorsAllowsCache: CorsOriginAllow[] | undefined;

  private get globalHooks(): Hooks {
    if (this._globalHooksCache === undefined) {
      this._globalHooksCache = mergeHooks([
        this.options.hooks ?? {},
        ...this.groupHooks
          .filter(hook => (hook as Record<PropertyKey, unknown>)[SECURE_HEADERS_MARKER] === true)
          .map(hook => ({ onSend: hook.onSend, onResponse: hook.onResponse })),
      ]);
    }
    return this._globalHooksCache;
  }

  private get globalCorsAllows(): CorsOriginAllow[] {
    if (this._globalCorsAllowsCache === undefined) {
      this._globalCorsAllowsCache = corsOriginAllowsFromHooks([
        this.options.hooks ?? {},
      ]);
    }
    return this._globalCorsAllowsCache;
  }

  /**
   * Cached merge of `options.hooks` plus every `app.use()` group hook, used on
   * the cold dispatch path (404, 405, and OPTIONS preflight) so perimeter
   * `beforeHandle` guards registered via `app.use()` still cover requests that
   * match no route.
   */
  private _coldPathHooksCache: Hooks | undefined;

  private get coldPathHooks(): Hooks {
    if (this._coldPathHooksCache === undefined) {
      this._coldPathHooksCache = mergeHooks([
        this.options.hooks ?? {},
        ...this.groupHooks,
      ]);
    }
    return this._coldPathHooksCache;
  }

  constructor(options: AppOptions = {}) {
    const resolved = applySecurityPreset(options);
    // Defaults are applied after the caller's options so an explicit
    // `undefined` falls back to the default instead of erasing it, and every
    // numeric limit is validated: `Number(process.env.UNSET)` is NaN, and
    // `x > NaN` is always false, so a NaN limit used to switch it off.
    this.options = {
      ...resolved,
      validateResponses:
        resolved.validateResponses ?? DEFAULTS.validateResponses,
      bodyLimitBytes: numericOption("bodyLimitBytes", resolved.bodyLimitBytes, DEFAULTS.bodyLimitBytes),
      requestTimeoutMs: numericOption("requestTimeoutMs", resolved.requestTimeoutMs, DEFAULTS.requestTimeoutMs),
      requestTimeoutStatus: timeoutStatusOption(resolved.requestTimeoutStatus),
      maxHeaderCount: numericOption("maxHeaderCount", resolved.maxHeaderCount, DEFAULTS.maxHeaderCount),
      jsonMaxKeys: numericOption("jsonMaxKeys", resolved.jsonMaxKeys, DEFAULTS.jsonMaxKeys),
      jsonMaxDepth: numericOption("jsonMaxDepth", resolved.jsonMaxDepth, DEFAULTS.jsonMaxDepth),
    };
    this.fingerprint = fingerprintOption(
      resolved.poweredBy,
      resolved.stripServerHeaders !== false,
    );
    // `env` outranks NODE_ENV and `production`, so an unrecognized value
    // (`"Production"`, `"staging"`, `""` from an unset variable) must not
    // silently resolve to non-production and turn the boot guards and 5xx
    // detail redaction off.
    const env: unknown = this.options.env;
    if (env !== undefined && env !== "development" && env !== "production" && env !== "test") {
      throw new Error(
        `app({ env }) must be "development", "production" or "test"; got ${JSON.stringify(env)}. ` +
        "Omit it to fall back to NODE_ENV.",
      );
    }
    // Telemetry is resolved before the logger so the logger's write sink can
    // tee into the OTLP log exporter. Inert when no endpoint is configured.
    const telemetryOpt = options.telemetry;
    this.telemetry =
      telemetryOpt === undefined || telemetryOpt === false
        ? undefined
        : createAppTelemetry(telemetryOpt === true ? {} : telemetryOpt);
    const telemetryWrite = this.telemetry?.logWrite;
    this.log =
      options.logger === false
        ? noopLogger
        : options.logger &&
          typeof (options.logger as Logger).info === "function"
          ? (options.logger as Logger)
          : createLogger({
            level: (options.logger as any)?.level ?? "info",
            ...(telemetryWrite !== undefined
              ? { write: telemetryWrite }
              : {}),
          });

    this.warnOnEnvMismatch();
    this.warnUnrecognizedNodeEnv();
    this.warnPartiallyDisabledDefaults();
    if (this.options.allowedHosts !== undefined) {
      this.hostMatcher = compileAllowedHosts(this.options.allowedHosts);
    }
    this.assertDisconnectStatusCode();
    assertBehindProxy(this.options.behindProxy);
    if (this.options.hooks) this.assertSecureHookConfig(this.options.hooks);
    this.assertInsecureDefaultsAcknowledged();
    this.logSecurityPresetIfApplied(options);
    this.installSecureDefaults();
    this.maybeInstallCrashHandlers();
    this.maybeMountDocs();
    this.maybeMountAsyncAPI();
    if (this.telemetry !== undefined) {
      // Tracing first so the span is open before the metrics timer starts.
      if (this.telemetry.traceHooks !== undefined) this.use(this.telemetry.traceHooks);
      if (this.telemetry.hooks !== undefined) this.use(this.telemetry.hooks);
      const telemetry = this.telemetry;
      this.onClose(() => telemetry.flush());
      this.log.info(
        {
          event: "telemetry.otlp",
          active: telemetry.endpoint !== null,
          // Endpoint only (userinfo and query already stripped) — OTLP
          // headers may carry tenant credentials.
          endpoint: telemetry.endpoint ?? undefined,
          traces: telemetry.traces !== null,
        },
        telemetry.endpoint !== null
          ? "OTLP telemetry export active"
          : "Telemetry enabled but no OTEL_EXPORTER_OTLP_ENDPOINT configured; export disabled",
      );
    }
  }

  /**
   * Validate {@link AppOptions.disconnectStatusCode}.
   * Refuses anything outside `[400, 499]` (except `0`, which disables the
   * rewrite). Throws at construction time so the misconfiguration cannot
   * survive past boot.
   */
  private assertDisconnectStatusCode(): void {
    const v = this.options.disconnectStatusCode;
    if (v === undefined || v === 0) return;
    if (!Number.isInteger(v) || v < 400 || v > 499) {
      throw new Error(
        `disconnectStatusCode must be an integer in [400, 499] or 0; got ${String(v)}.`,
      );
    }
  }

  /**
   * Master-flag escape-hatch enforcement. When
   * `secureDefaults: false` is set, the framework:
   *  - refuses-to-construct in production unless
   *    `acknowledgeInsecureDefaults: true` is also set; closes the
   *    "developer flipped the flag off while debugging and shipped to
   *    production" footgun.
   *  - emits a once-per-process `error` log naming every default the flag
   *    disables, so operators see the blast radius even if the option was
   *    set deep in shared configuration.
   */
  private assertInsecureDefaultsAcknowledged(): void {
    if (this.options.secureDefaults !== false) return;
    const inProduction = this.isProduction();
    if (inProduction && this.options.acknowledgeInsecureDefaults !== true) {
      throw new Error(
        "app({ secureDefaults: false }) is refused in production. " +
        "secureDefaults turns off the entire secure-by-default " +
        "surface (auto secureHeaders, cross-origin guard, crash-on-unhandled-rejection, " +
        "trustProxy guard, csrf/session boot guard, weak-secret refuse-to-boot, " +
        "cors({ origin: '*' }) refuse-to-boot, anonymous-stateful-plugin refuse-to-boot). " +
        "If you really need this in production, also pass " +
        "acknowledgeInsecureDefaults: true to confirm. Prefer per-feature opt-outs " +
        "(secureHeaders: false, corsCrossOriginGuard: false, crashOnUnhandledRejection: false, " +
        'trustProxy: false, csrf: "off") instead. ' +
        "See https://daloyjs.dev/docs/security/secure-defaults-enforcement.",
      );
    }
    if (!insecureDefaultsLoggedThisProcess) {
      insecureDefaultsLoggedThisProcess = true;
      this.log.error(
        {
          event: "secure_defaults.disabled",
          production: inProduction,
          acknowledged: this.options.acknowledgeInsecureDefaults === true,
          disabled: DISABLED_BY_INSECURE_DEFAULTS,
        },
        `app({ secureDefaults: false }) disables: ${DISABLED_BY_INSECURE_DEFAULTS.join(", ")}.`,
      );
    }
  }

  /**
   * Emit the one-time boot audit entry for an applied security preset.
   * Called from the constructor with the *original* (pre-preset) options
   * so the log captures which fields the preset filled in vs. which the
   * caller set explicitly. Logged at `info` so the line shows up in
   * standard production log shipping without being noisy.
   *
   * Operators can audit the live posture at any time through
   * {@link App.getSecurityPosture}.
   *
   * @since 0.34.0
   */
  private logSecurityPresetIfApplied(originalOptions: AppOptions): void {
    if (originalOptions.preset !== "internal-service") return;
    const userOverrode: string[] = [];
    if (originalOptions.secureHeaders !== undefined)
      userOverrode.push("secureHeaders");
    if (originalOptions.corsCrossOriginGuard !== undefined) {
      userOverrode.push("corsCrossOriginGuard");
    }
    if (originalOptions.csrf !== undefined) userOverrode.push("csrf");
    if (originalOptions.trustProxy !== undefined)
      userOverrode.push("trustProxy");
    if (originalOptions.behindProxy !== undefined)
      userOverrode.push("behindProxy");
    this.log.info(
      {
        event: "security.preset.applied",
        preset: "internal-service",
        disabled: INTERNAL_SERVICE_PRESET_DISABLED,
        kept: INTERNAL_SERVICE_PRESET_KEPT,
        userOverrode,
      },
      `Applied security preset "internal-service": disabled ${INTERNAL_SERVICE_PRESET_DISABLED.length} topology-dependent guards; kept ${INTERNAL_SERVICE_PRESET_KEPT.length} input/credential/SSRF guards on. See app.getSecurityPosture() for the live snapshot.`,
    );
  }

  /**
   * Structured snapshot of the live security posture. Returns the same
   * data the constructor logs under the `security.preset.applied` audit
   * event plus the resolved values of every secure-by-default knob, so
   * operators can build a `/__security` introspection route or a CI
   * audit without parsing the framework source.
   *
   * @since 0.34.0
   */
  getSecurityPosture(): {
    preset: SecurityPreset | undefined;
    secureDefaults: boolean;
    secureHeaders: boolean;
    corsCrossOriginGuard: boolean;
    csrf: "off" | "on";
    crashOnUnhandledRejection: boolean | "default";
    trustProxy: true | false | "unconfigured";
    bodyLimitBytes: number;
    requestTimeoutMs: number;
    maxHeaderCount: number;
    jsonMaxKeys: number;
    jsonMaxDepth: number;
    stripServerHeaders: boolean;
    /** `X-Powered-By` value advertised via `poweredBy`, or `false` (default). @since 1.19.0 */
    poweredBy: string | false;
    production: boolean;
    /**
     * Routes that override `bodyLimitBytes` and/or `requestTimeoutMs`.
     * `authenticated` is `true` when an authentication hook is in the route's
     * effective chain. Empty when every route inherits the app values.
     * @since 1.21.0
     */
    routeOverrides: readonly RouteLimitOverride[];
  } {
    const o = this.options;
    const routeOverrides: RouteLimitOverride[] = [];
    for (const m of this.routeSecurityMarkers) {
      if (m.bodyLimitBytes === undefined && m.requestTimeoutMs === undefined) continue;
      routeOverrides.push(
        Object.freeze({
          method: m.method,
          path: m.path,
          bodyLimitBytes: m.bodyLimitBytes,
          requestTimeoutMs: m.requestTimeoutMs,
          authenticated: m.hasAuth,
        }),
      );
    }
    return Object.freeze({
      preset: o.preset,
      secureDefaults: o.secureDefaults !== false,
      secureHeaders: o.secureDefaults !== false && o.secureHeaders !== false,
      corsCrossOriginGuard:
        o.secureDefaults !== false && o.corsCrossOriginGuard !== false,
      csrf: o.csrf === "off" ? "off" : "on",
      crashOnUnhandledRejection:
        o.crashOnUnhandledRejection === undefined
          ? "default"
          : o.crashOnUnhandledRejection,
      trustProxy: o.trustProxy === undefined ? "unconfigured" : o.trustProxy,
      bodyLimitBytes: this.options.bodyLimitBytes,
      requestTimeoutMs: this.options.requestTimeoutMs,
      maxHeaderCount: this.options.maxHeaderCount ?? DEFAULT_MAX_HEADER_COUNT,
      jsonMaxKeys: this.options.jsonMaxKeys ?? DEFAULTS.jsonMaxKeys,
      jsonMaxDepth: this.options.jsonMaxDepth ?? DEFAULTS.jsonMaxDepth,
      stripServerHeaders: o.stripServerHeaders !== false,
      poweredBy: typeof this.fingerprint === "string" ? this.fingerprint : false,
      production: this.isProduction(),
      routeOverrides: Object.freeze(routeOverrides),
    });
  }

  /**
   * Install the secure-by-default global hooks. Currently:
   *  - {@link secureHeaders} as a group-level hook so every response carries
   *    the hardened baseline (HSTS, X-Frame-Options, nosniff, default CSP).
   *
   * Called once during construction — the CORS cross-origin guard lives
   * inside {@link App.fetch} because it needs the live request to decide.
   * The auto-installed `secureHeaders` instance only sets headers when the
   * response does not already carry them, so user-supplied
   * `app.use(secureHeaders({...}))` still wins per-header.
   */
  private installSecureDefaults(): void {
    if (this.options.secureDefaults === false) return;
    if (this.options.secureHeaders !== false) {
      const opts =
        this.options.secureHeaders &&
          typeof this.options.secureHeaders === "object"
          ? this.options.secureHeaders
          : {};
      const auto = secureHeadersMiddleware(opts);
      (auto as Record<PropertyKey, unknown>)[AUTO_SECURE_HEADERS_MARKER] = true;
      this.groupHooks.push(auto);
    }
    // Opt-in load-shedding pressure monitor.
    if (this.options.loadShedding) {
      const lsOpts =
        typeof this.options.loadShedding === "object"
          ? this.options.loadShedding
          : {};
      this.groupHooks.push(loadSheddingMiddleware(lsOpts));
    }
  }

  /**
   * Crash-on-unrecoverable-error guard. Installs Node-process-level
   * listeners for `unhandledRejection` and `uncaughtException` that log
   * through the pluggable logger and call `process.exit(1)`. Idempotent via
   * a module-level latch so multiple `new App()` instantiations in the same
   * process do not double-register; the most recently constructed App's
   * logger is used. No-op on runtimes without `process.on` (Workers / Edge
   * / Fastly), in non-production by default, and when
   * `crashOnUnhandledRejection: false` or `secureDefaults: false`.
   */
  private maybeInstallCrashHandlers(): void {
    if (this.options.crashOnUnhandledRejection === false) return;
    if (
      this.options.crashOnUnhandledRejection === undefined &&
      (this.options.secureDefaults === false || !this.isProduction())
    ) {
      return;
    }
    if (typeof process === "undefined" || typeof process.on !== "function") {
      return;
    }
    setActiveCrashLogger(this.log);
    if (crashHandlersInstalled) return;
    crashHandlersInstalled = true;
    process.on("unhandledRejection", (reason: unknown) => {
      const log = activeCrashLogger ?? this.log;
      try {
        log.fatal(
          { event: "process.unhandledRejection", err: serializeErr(reason) },
          "Unhandled promise rejection — exiting (crashOnUnhandledRejection)",
        );
      } catch {
        /* swallow logger failure so we still exit */
      }
      process.exit(1);
    });
    process.on("uncaughtException", (err: unknown) => {
      const log = activeCrashLogger ?? this.log;
      try {
        log.fatal(
          { event: "process.uncaughtException", err: serializeErr(err) },
          "Uncaught exception — exiting (crashOnUnhandledRejection)",
        );
      } catch {
        /* swallow logger failure so we still exit */
      }
      process.exit(1);
    });
  }

  /**
   * Emit a one-time `warn` when the explicit {@link AppOptions.env} option
   * disagrees with `process.env.NODE_ENV`. Silent when either signal is
   * missing — surfacing only real misconfiguration.
   */
  private warnOnEnvMismatch(): void {
    const env = this.options.env;
    if (env === undefined) return;
    const nodeEnv = readNodeEnv();
    if (nodeEnv && nodeEnv !== env) {
      this.log.warn(
        { event: "env.mismatch", env, nodeEnv },
        `app({ env: "${env}" }) disagrees with NODE_ENV="${nodeEnv}"`,
      );
    }
  }

  /**
   * Resolve whether the app is running in production. Honours the explicit
   * {@link AppOptions.env} option first, then {@link AppOptions.production},
   * then falls back to `NODE_ENV === "production"`. Used by the docs
   * auto-mount and error response detail stripping.
   */
  /**
   * Whether 5xx problem `detail` is redacted. Fails closed: only an explicit
   * `env: "development" | "test"`, or (with no `env`) a `NODE_ENV` of
   * `development` / `test` together with `production` not `true`, reveals it.
   */
  private redactsErrorDetail(): boolean {
    if (this._redactDetailCache !== undefined) return this._redactDetailCache;
    let v: boolean;
    // Fails closed: anything but an explicit development/test env redacts.
    if (this.options.env !== undefined) v = this.options.env !== "development" && this.options.env !== "test";
    else if (this.options.production === true) v = true;
    else v = !nodeEnvRevealsErrorDetail();
    this._redactDetailCache = v;
    return v;
  }

  private isProduction(): boolean {
    if (this._productionCache !== undefined) return this._productionCache;
    let v: boolean;
    if (this.options.env !== undefined) v = this.options.env === "production";
    else if (this.options.production !== undefined) v = this.options.production;
    else
      v = readNodeEnv() === "production";
    this._productionCache = v;
    return v;
  }

  /**
   * Cross-origin guard. Rejects state-changing requests (`POST` /
   * `PUT` / `PATCH` / `DELETE`) that carry an `Origin` header pointing at a
   * different origin than the request URL when no {@link cors} hook is
   * registered (neither at the app level nor on the matched route). Throws
   * a {@link ForbiddenError} that surfaces as `403 application/problem+json`
   * so the rejection is loud rather than silently allowing the unintended
   * cross-origin write.
   *
   * Disabled when {@link AppOptions.secureDefaults} is `false` or
   * {@link AppOptions.corsCrossOriginGuard} is `false`. Same-origin
   * requests, GET / HEAD / OPTIONS, requests with no `Origin` header, and
   * routes whose hook chain includes a `cors()` policy allowing the origin
   * are unaffected. Each policy predicate also receives the request, so a
   * `cors()` wrapped in `except()` declines on the paths it exempts.
   */
  private assertCrossOriginAllowed(
    request: Request,
    requestUrl: string | URL,
    method: HttpMethod,
    corsOriginAllows: CorsOriginAllow[],
  ): void {
    if (this.options.secureDefaults === false) return;
    if (this.options.corsCrossOriginGuard === false) return;
    if (
      method !== "POST" &&
      method !== "PUT" &&
      method !== "PATCH" &&
      method !== "DELETE"
    ) {
      return;
    }
    const origin = request.headers.get("origin");
    if (!origin) return;
    if (origin === "null") {
      if (corsOriginAllows.some((allows) => allows(origin, request))) return;
      throw new ForbiddenError(
        "Cross-origin state-changing request rejected: opaque Origin requires an allowing cors() policy.",
      );
    }
    // Fast path: when both the Origin header and the request URL are in the
    // trivially-normalized shape (lowercase ASCII scheme://host[:port] with
    // no userinfo / percent-escapes / IPv6 brackets), their origins can be
    // compared as plain strings without two `new URL()` constructions per
    // request. Anything unusual returns `undefined` and falls back to the
    // exact WHATWG comparison below — the guard's accept/reject semantics
    // are identical on both paths.
    const fastHeaderOrigin = getOriginFast(origin);
    if (fastHeaderOrigin !== undefined) {
      const fastReqOrigin =
        typeof requestUrl === "string"
          ? getOriginFast(requestUrl)
          : requestUrl.origin;
      if (fastReqOrigin !== undefined) {
        if (fastHeaderOrigin === fastReqOrigin) return;
        if (corsOriginAllows.some((allows) => allows(origin, request))) return;
        throw new ForbiddenError(
          `Cross-origin ${method} from "${fastHeaderOrigin}" rejected: no registered cors() policy allows that origin. ` +
          `Register cors({ origin: [...] }) via app.use(...) to allow it, or pass ` +
          `app({ corsCrossOriginGuard: false }) / app({ secureDefaults: false }) to disable this guard.`,
        );
      }
    }
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      // Malformed Origin header — refuse loudly.
      throw new ForbiddenError(
        "Cross-origin state-changing request rejected: malformed Origin header.",
      );
    }
    const reqOrigin =
      typeof requestUrl === "string"
        ? new URL(requestUrl).origin
        : requestUrl.origin;
    if (originUrl.origin === reqOrigin) return;
    if (corsOriginAllows.some((allows) => allows(origin, request))) return;
    throw new ForbiddenError(
      `Cross-origin ${method} from "${originUrl.origin}" rejected: no registered cors() policy allows that origin. ` +
      `Register cors({ origin: [...] }) via app.use(...) to allow it, or pass ` +
      `app({ corsCrossOriginGuard: false }) / app({ secureDefaults: false }) to disable this guard.`,
    );
  }

  /**
   * Sync boot guard. Inspects a hook layer being installed via
   * {@link App.use} and refuses-to-boot when:
   *
   *  - `cors({ origin: "*" })` is registered while resolved environment is
   *    `production`;
   *  - `session({ secret })` is registered while resolved environment is
   *    `production` and any secret fails {@link assertStrongSecret}.
   *
   * Disabled when `secureDefaults: false`. Thrown errors propagate out of
   * `app.use(...)` so the process exits during startup rather than serving
   * a misconfigured surface.
   */
  private assertSecureHookConfig(hooks: Hooks): void {
    // Hooks that read raw request bytes themselves (idempotency's raw-body
    // fingerprint) learn the App body limit here, once, at registration, so
    // they never read more than the framework itself would accept.
    const bodyLimitHook = (hooks as Record<PropertyKey, unknown>)[APP_BODY_LIMIT_HOOK];
    if (typeof bodyLimitHook === "function") {
      (bodyLimitHook as (limit: number) => void)(this.options.bodyLimitBytes);
    }
    // Client-identity guards (rateLimit, loginThrottle) given no trust options
    // of their own learn the App's behindProxy posture here, so behind a proxy
    // they key on the real client instead of collapsing every caller onto the
    // proxy's address (one shared bucket that any client can drain).
    // A guard that trusts X-Forwarded-For from any peer contradicts an App that
    // says no proxy is in front: any client could then choose its own IP and
    // walk past the rate limit / ban / allowlist the guard enforces.
    const trustsForwarded = (hooks as Record<PropertyKey, unknown>)[FORWARDED_TRUST_MARKER];
    if (typeof trustsForwarded === "string" && this.options.behindProxy === "none") {
      throw new Error(
        `${trustsForwarded} trusts X-Forwarded-For (trustProxyHeaders: true or trustedHops), but ` +
        `app({ behindProxy: "none" }) says no proxy is in front, so any client could set its own ` +
        `IP. Drop the guard's proxy-trust option (it follows the App's behindProxy), or declare ` +
        `the real topology with app({ behindProxy: { hops } | { cidrs } }).`,
      );
    }
    if (
      (hooks as Record<PropertyKey, unknown>)[SESSION_MEMORY_STORE_MARKER] === true &&
      this.isProduction() &&
      !this.memorySessionWarned
    ) {
      this.memorySessionWarned = true;
      this.log.warn(
        { event: "session.memory_store_in_production" },
        "session() uses the in-memory store in production: sessions vanish on restart, and a logout " +
        "or revocation on one instance does not reach the others. Pass a shared store (Redis, KV, a database).",
      );
    }
    const corsPolicy = (hooks as Record<PropertyKey, unknown>)[CORS_POLICY_MARKER];
    if (corsPolicy !== undefined && !this.corsPolicies.includes(corsPolicy as CorsPolicySummary)) {
      this.corsPolicies.push(corsPolicy as CorsPolicySummary);
    }
    // Hooks with production-only refusals (jwk() without an audience) learn
    // the App's resolved environment here, so `env: "production"` counts even
    // when NODE_ENV is unset. They throw to refuse the registration.
    const productionHook = (hooks as Record<PropertyKey, unknown>)[APP_PRODUCTION_HOOK];
    if (typeof productionHook === "function") {
      (productionHook as (production: boolean) => void)(this.isProduction());
    }
    // clientCertAuth({ header }) reports its identity-header names so the
    // boot guards and the per-request spoofable-header refusal can treat
    // them like the spoofable client-IP headers they are.
    const clientCertHeaderMode = (hooks as Record<PropertyKey, unknown>)[CLIENT_CERT_HEADER_MODE];
    if (clientCertHeaderMode !== undefined) {
      const marker = clientCertHeaderMode as ClientCertHeaderModeMarker;
      for (const name of marker.headerNames) this.clientCertHeaderModeNames.add(name);
    }
    const behindProxyHook = (hooks as Record<PropertyKey, unknown>)[APP_BEHIND_PROXY_HOOK];
    if (typeof behindProxyHook === "function") {
      // In production, say so once when a guard cannot tell clients apart and
      // falls back to one shared bucket (edge platforms have no TCP peer).
      const onSharedBucket = this.isProduction()
        ? () =>
          this.log.warn(
            { event: "rate-limit.shared-bucket", behindProxy: this.options.behindProxy ?? null },
            "rateLimit() cannot identify the client, so every caller shares one bucket and one " +
            "client can exhaust it for everyone. On Vercel, Cloudflare Workers, Netlify, Fly.io, " +
            "Render, Railway or Heroku set app({ behindProxy: { hops: 1 } }).",
          )
        : undefined;
      (behindProxyHook as (cfg: unknown, onSharedBucket?: () => void) => void)(
        this.options.behindProxy,
        onSharedBucket,
      );
    }
    // Always-on correctness guard (independent of secureDefaults / environment).
    // A hook bundle must be a single Hooks object. Passing an ARRAY — or any
    // object carrying none of the recognized hook keys — is a silent no-op: the
    // framework reads `.beforeHandle` / `.onSend` / ... off it, finds
    // `undefined`, and applies NOTHING. A route that looks guarded
    // (`hooks: [ipRestriction(...), bearerAuth(...)]`) would then ship wide open.
    // TypeScript already rejects an array literal here; this catches JS callers,
    // spreads, and `as`-casts, where the silent runtime skip is the dangerous part.
    if (hooks !== null && typeof hooks === "object") {
      const HOOK_KEYS = [
        "onRequest",
        "preBody",
        "beforeHandle",
        "afterHandle",
        "onError",
        "onSend",
        "onResponse",
      ] as const;
      const carriesAHook = HOOK_KEYS.some(
        (k) => typeof (hooks as Record<string, unknown>)[k] === "function",
      );
      if (!carriesAHook) {
        if (Array.isArray(hooks)) {
          throw new Error(
            "Hooks must be a single Hooks object, not an array. To run multiple " +
            "hook bundles (e.g. ipRestriction + bearerAuth) on one route, compose " +
            "them with every(...) (all must pass) or some(...) (any may pass) from " +
            "@daloyjs/core. Passing an array silently applies NO hooks, leaving the " +
            "route unguarded.",
          );
        }
        if (Object.keys(hooks).length > 0) {
          throw new Error(
            "Hooks object carries none of the recognized hook keys (onRequest, preBody, " +
            "beforeHandle, afterHandle, onError, onSend, onResponse), so it would " +
            "silently apply no hooks. To compose multiple hook bundles use " +
            "every(...) / some(...) from @daloyjs/core.",
          );
        }
        // An empty object `{}` carries no hook and makes no false promise of one;
        // it is an explicit no-op, equivalent to omitting `hooks`, and is allowed.
      }
    }

    if (this.options.secureDefaults === false) return;
    const record = hooks as Record<PropertyKey, unknown>;
    if (!this.isProduction()) {
      // The refusals below are production-only. When the environment is
      // *indeterminate* (no explicit `env` / `production` option and no
      // `NODE_ENV` — the common default on edge runtimes such as Workers /
      // Deno Deploy / Vercel), those refusals never fire, so a risky
      // config could ship unguarded. Surface that once as a warning when such
      // a config is actually present. Enforcement is unchanged — this only
      // makes the silent skip observable. The runtime itself is deliberately
      // NOT sniffed (that would couple the core to specific platforms and
      // break runtime portability); we key only on "is the env signal absent?".
      if (this.isEnvIndeterminate()) {
        this.warnIndeterminateEnvSecurity(record);
      }
      return;
    }
    if (record[CORS_WILDCARD_ORIGIN_MARKER] === true) {
      throw new Error(
        'cors({ origin: "*" }) (or an origin predicate that accepts any origin) refused in production: a wildcard CORS origin exposes every state-changing route cross-origin. ' +
        "Replace the wildcard with an explicit allowlist (string[] or predicate), or pass " +
        "app({ secureDefaults: false }) to disable this guard.",
      );
    }
    if (record[SESSION_HOOK_MARKER] === true) {
      const secrets = record[SESSION_SECRETS_MARKER];
      if (Array.isArray(secrets)) {
        for (const s of secrets) {
          assertStrongSecret(s, "session");
        }
      }
    }
  }

  /**
   * Whether the resolved runtime environment is indeterminate: no explicit
   * {@link AppOptions.env} / {@link AppOptions.production} was provided AND
   * `process.env.NODE_ENV` is unset, empty, or not one of `development`,
   * `test`, `production` (e.g. `staging` or `prod`, which used to switch the
   * production refusals off without a word). This is the common default on
   * edge runtimes (Cloudflare Workers, Deno Deploy), which have no
   * `NODE_ENV`. Deliberately does not sniff the runtime — it only reports
   * whether the environment signal is absent — so it stays runtime-portable.
   *
   * @returns `true` when neither an explicit option nor `NODE_ENV` resolves the
   * environment; `false` otherwise (including when `NODE_ENV` is `development` /
   * `test`, which is a known, non-production answer).
   */
  private isEnvIndeterminate(): boolean {
    if (
      this.options.env !== undefined ||
      this.options.production !== undefined
    ) {
      return false;
    }
    const nodeEnv = readNodeEnv();
    return (
      nodeEnv !== "development" && nodeEnv !== "test" && nodeEnv !== "production"
    );
  }

  /**
   * In production, log one warning listing secure defaults that were switched
   * off individually. `secureDefaults: false` already logs its own error; this
   * covers the per-feature opt-outs, which were otherwise silent.
   */
  private warnPartiallyDisabledDefaults(): void {
    const o = this.options;
    if (o.secureDefaults === false || !this.isProduction()) return;
    const off: string[] = [];
    if (o.secureHeaders === false) off.push("secureHeaders: false (no CSP / HSTS / frame protection)");
    if (o.corsCrossOriginGuard === false) off.push("corsCrossOriginGuard: false (cross-site writes not rejected)");
    if (o.csrf === "off") off.push('csrf: "off" (no CSRF boot guard)');
    if (o.crashOnUnhandledRejection === false) off.push("crashOnUnhandledRejection: false");
    if (off.length === 0) return;
    this.log.warn(
      { event: "secure_defaults.partially_disabled", disabled: off },
      `Production app with secure defaults switched off: ${off.join("; ")}. ` +
      "Confirm each is intended; together they can leave cookie-authenticated routes open to cross-site requests.",
    );
  }

  /**
   * Log once per process when `NODE_ENV` holds a value DaloyJS does not
   * recognize, because only exactly `production` enables the production
   * refusals. Silent when `env` / `production` is passed explicitly.
   */
  private warnUnrecognizedNodeEnv(): void {
    if (unrecognizedNodeEnvWarned) return;
    if (this.options.env !== undefined || this.options.production !== undefined) return;
    const nodeEnv = readNodeEnv();
    if (
      nodeEnv === undefined ||
      nodeEnv === "" ||
      nodeEnv === "development" ||
      nodeEnv === "test" ||
      nodeEnv === "production"
    ) {
      return;
    }
    unrecognizedNodeEnvWarned = true;
    this.log.warn(
      { event: "env.unrecognized", nodeEnv },
      `NODE_ENV="${nodeEnv}" is not recognized. Only "production" enables the production ` +
      `refusals (boot guards, proxy-header refusal, insecure-default checks), so they are logged ` +
      `as warnings instead of enforced. Set app({ env: "production" }) for a production-like ` +
      `deploy, or app({ env: "development" }) to silence this.`,
    );
  }

  /**
   * Emit a single once-per-process warning when a production-only secure-default
   * refusal (wildcard CORS origin, weak session secret) would not fire purely
   * because the environment is indeterminate (see {@link isEnvIndeterminate}).
   * Routed through the logger, so `logger: false` silences it. Only warns when a
   * risky config is actually present, so a clean app stays quiet. Changes no
   * enforcement; pure observability for the documented "set `env` on edge"
   * requirement.
   *
   * @param record - The hook object, carrying the wildcard-CORS / session
   * markers used by {@link assertSecureHookConfig}.
   */
  private warnIndeterminateEnvSecurity(
    record: Record<PropertyKey, unknown>,
  ): void {
    if (indeterminateEnvSecurityWarnedThisProcess) return;
    const risky: string[] = [];
    if (record[CORS_WILDCARD_ORIGIN_MARKER] === true) {
      risky.push('cors({ origin: "*" })');
    }
    if (record[SESSION_HOOK_MARKER] === true) {
      const secrets = record[SESSION_SECRETS_MARKER];
      if (Array.isArray(secrets)) {
        const hasWeak = secrets.some((s) => {
          try {
            assertStrongSecret(s, "session");
            return false;
          } catch {
            return true;
          }
        });
        if (hasWeak) risky.push("a weak session secret");
      }
    }
    if (risky.length === 0) return;
    indeterminateEnvSecurityWarnedThisProcess = true;
    this.log.warn(
      { event: "secure_defaults.env_indeterminate", risky },
      `DaloyJS: ${risky.join(" and ")} present, but the runtime environment is indeterminate ` +
      `(no env option and no NODE_ENV). The production-only refuse-to-boot guard is therefore ` +
      `inactive. If this is production (e.g. an edge runtime), set app({ env: "production" }).`,
    );
  }

  private assertRouteAuthPayloadConfig(
    route: RouteDefinition<any, any, any, any>,
  ): void {
    const auth = route.auth;
    if (!auth || auth.payload !== false) return;
    const scheme = this.options.openapi?.securitySchemes?.[auth.scheme];
    if (!securitySchemeRequiresPayloadAuth(scheme)) return;
    throw new Error(
      `Route ${route.method} ${route.path} declares auth.payload: false, ` +
      `but security scheme "${auth.scheme}" requires payload authentication. ` +
      `Remove the route-level opt-out or use a scheme without requirePayloadAuth: true.`,
    );
  }

  private resetBootGuardCache(): void {
    this.bootGuard.checked = false;
    this.bootGuard.error = undefined;
  }

  /**
   * First-request boot guard. Verifies that the assembled hook
   * chain + route table is internally consistent before any user handler
   * runs. Refuses in production + `secureDefaults` only; with no environment
   * signal at all each violation is logged once instead. The adapters also run
   * the same checks at startup through {@link App.assertSecureConfig}. Checks:
   *
   * 1. **Shadow auth** — a route that declares an `auth:` requirement (so it is
   *    advertised as protected in the OpenAPI `security` list) must have an
   *    authentication hook ({@link AUTH_HOOK_MARKER}) in its effective chain.
   *    Otherwise it accepts unauthenticated requests while claiming protection.
   * 2. **Unauthenticated MCP** — a route from {@link mcpRoutes} must have an
   *    auth hook unless it opted out with `mcpRoutes(path, handler, { public: true })`.
   *    MCP tools are model-controlled and side-effecting, so a public one is a
   *    high-impact default. The same rule covers `a2aRoutes()` (opt-out
   *    `{ public: true }`), since peer agents drive `onMessage` just as models
   *    drive MCP tools.
   * 3. **Cache ahead of tenancy** — a `responseCache()` that runs before
   *    `tenancy()` builds its key before the tenant exists in `ctx.state`, so
   *    every tenant collides on one entry and one tenant's response is served to
   *    the next caller (CWE-524).
   * 4. **Missing CSRF** — when `session()` is installed and any route accepts a
   *    state-changing method (`POST`/`PUT`/`PATCH`/`DELETE`), a `csrf()` hook
   *    (or third-party equivalent stamped with {@link CSRF_HOOK_MARKER}) must
   *    also be present. Skipped when `app({ csrf: "off" })`.
   *
   * Opt out of all guards with `app({ secureDefaults: false })`. Runs once per
   * App between registration changes; the result is cached so the fast path is a
   * single boolean check.
   */
  private assertBootGuards(): void {
    if (this.bootGuard.checked) {
      if (this.bootGuard.error) throw this.bootGuard.error;
      return;
    }
    this.bootGuard.checked = true;
    if (this.options.secureDefaults === false) return;
    // Per the risk register: boot guards only refuse in production so CI /
    // staging surfaces that ship sample secrets / no CSRF token while
    // iterating do not pay the refuse-to-boot cost. With no environment signal
    // at all (edge runtimes have no NODE_ENV) the refusals cannot be told apart
    // from a deploy, so every would-be refusal is logged instead of skipped —
    // except the FAIL_CLOSED_WHEN_INDETERMINATE set, whose violations are
    // silent identity / data-isolation breaches that a warning cannot undo.
    if (!this.isProduction()) {
      if (this.isEnvIndeterminate()) {
        const issues = this.collectBootGuardIssues();
        // Fail closed for guards whose violation is a silent identity or
        // data-isolation breach that a log warning cannot undo: a shared
        // cache keyed before tenant resolution leaks one tenant's body to
        // another, and a certificate-identity header with no declared proxy
        // posture authenticates a forged principal. Edge runtimes carry no
        // NODE_ENV, so "indeterminate" there *is* the production deploy.
        const fatal = issues.find((i) => FAIL_CLOSED_WHEN_INDETERMINATE.has(i.code));
        if (fatal) {
          this.bootGuard.error = new Error(fatal.message);
          throw this.bootGuard.error;
        }
        this.warnIndeterminateBootGuards(issues);
      }
      return;
    }
    const issues = this.collectBootGuardIssues();
    if (issues.length === 0) return;
    this.bootGuard.error = new Error(issues[0]!.message);
    throw this.bootGuard.error;
  }

  /**
   * Run the boot guards on demand and report every violation at once, instead
   * of waiting for the first request (where a serverless app would answer
   * `500` to live traffic). The adapters call this when they start
   * (`serve()`, `toFetchHandler()`, `toLambdaHandler()`, ...) so a
   * misconfiguration fails the deploy, and `daloy doctor` calls it in CI.
   *
   * The guards are the ones listed under "boot guards" in the docs: shadow
   * auth, unauthenticated MCP / A2A routes, `responseCache()` ahead of
   * `tenancy()`, a stored-response layer ahead of `rateLimit()`,
   * `session()` without `csrf()`, and `clientCertAuth({ header })` without
   * a declared proxy posture. They are skipped under
   * `secureDefaults: false`. The first-request check still runs, so routes
   * registered after this call are covered too.
   *
   * @param options - `production` overrides the App's resolved environment
   *   (pass `true` in CI to check a production config from a dev machine).
   * @returns Every violation found, in guard order; empty when the config is clean.
   * @throws Error listing every violation when the effective environment is
   *   production. Also throws outside production when the environment signal
   *   is indeterminate (no `env` / `production` / `NODE_ENV`) and a violation
   *   is a silent identity or data-isolation breach
   *   (`cache-before-tenancy`, `mtls-header-without-proxy`) — a warning cannot
   *   undo a leaked response or a forged principal. Other violations with no
   *   environment signal are logged once as a warning.
   * @since 1.5.3
   */
  assertSecureConfig(options: { production?: boolean } = {}): readonly SecureConfigIssue[] {
    if (this.options.secureDefaults === false) return [];
    const issues = this.collectBootGuardIssues();
    const production = options.production ?? this.isProduction();
    if (production && issues.length > 0) {
      throw new Error(
        `Insecure configuration refused (${issues.length} issue${issues.length === 1 ? "" : "s"}):\n` +
        issues.map((issue, i) => `${i + 1}. ${issue.message}`).join("\n"),
      );
    }
    if (!production && options.production === undefined && this.isEnvIndeterminate()) {
      // Same fail-closed class as assertBootGuards: refuse the silent
      // identity / data-isolation breaches even without an environment
      // signal, warn on the rest.
      const fatal = issues.filter((i) => FAIL_CLOSED_WHEN_INDETERMINATE.has(i.code));
      if (fatal.length > 0) {
        throw new Error(
          `Insecure configuration refused (${fatal.length} issue${fatal.length === 1 ? "" : "s"}):\n` +
          fatal.map((issue, i) => `${i + 1}. ${issue.message}`).join("\n"),
        );
      }
      this.warnIndeterminateBootGuards(issues);
    }
    return issues;
  }

  /**
   * `Host` allowlist check with a one-entry memo keyed on the raw authority.
   * The memo only skips re-deriving the same answer; the matcher still
   * decides every distinct authority.
   */
  /**
   * Apply the App's `Host` allowlist (`allowedHosts`, or the development
   * allowlist `serve()` installs) to a request that bypasses the HTTP
   * dispatcher — the adapters' WebSocket upgrade paths. Without this, an
   * upgrade could be routed for a host the HTTP path rejects, which also
   * weakens `allowedOrigins: "same-origin"` (it compares `Origin` against the
   * request's own authority).
   *
   * @param url - The absolute request URL the adapter built for the upgrade.
   * @returns `true` when no allowlist is configured or the host is permitted.
   * @internal
   */
  isUpgradeHostAllowed(url: string): boolean {
    return this.hostMatcher === undefined || this.hostAllowed(url);
  }

  private hostAllowed(url: string): boolean {
    const start = url.indexOf("://") + 3;
    let end = url.indexOf("/", start);
    if (end === -1) end = url.length;
    const authority = url.slice(start, end);
    if (authority === this.lastHostAuthority) return this.lastHostVerdict;
    const verdict = this.hostMatcher!(hostnameOfUrl(url));
    this.lastHostAuthority = authority;
    this.lastHostVerdict = verdict;
    return verdict;
  }

  /**
   * Apply the App-level `cors()` policy (from `new App({ hooks })` or a
   * root-level `app.use(cors(...))`) to a response produced before any route
   * context existed: a `400` for a disallowed `Host`, a `431` header flood,
   * the production `500` for an unconfigured proxy, and other rejections that
   * happen before routing. Without it a browser reports those as a generic
   * "CORS error". Route-level `cors()` cannot apply here, because no route has
   * been matched. Same decorator as the route path: disallowed origins still
   * get no `Access-Control-Allow-Origin`, and an `except()` path exemption is
   * respected. Error path only, so it costs nothing on successful requests.
   */
  private applyAppCorsPolicy(request: Request, res: Response): void {
    const decorate = corsDecoratorFromHooks([this.options.hooks ?? {}, ...this.groupHooks]);
    if (decorate === undefined) return;
    try {
      decorate(request, res.headers);
    } catch {
      // A hook-supplied Response with immutable headers keeps them as-is.
    }
  }

  /**
   * A route that requires authentication was about to run (or answer from a
   * cache / replay) although no authentication hook ran and let the request
   * through, typically because `except()` exempted the path or a permissive
   * `some()` branch matched first. Skipped under `secureDefaults: false`.
   * Production fails closed with a `500`
   * (detail redacted); other environments log one warning per route and
   * continue, so local development keeps working while the gap is visible.
   */
  private refuseUnauthenticatedRoute(
    def: RouteDefinition<any, any, any, any>,
    state: Record<PropertyKey, unknown>
  ): void {
    // `secureDefaults: false` is the documented switch for every guard.
    if (this.options.secureDefaults === false) return;
    if (state[AUTH_OPTIONAL_PASS] === true) {
      // An `optional` auth middleware saw no credential. That is a legitimate
      // unauthenticated request, not a misconfiguration: answer 401.
      throw new UnauthorizedError("Authentication required");
    }
    const route = `${def.method} ${def.path}`;
    const message =
      `Route ${route} requires authentication (auth:, an MCP/A2A endpoint, or requireAuth) ` +
      `but no authentication hook ran for this request. An auth hook is in its chain, but ` +
      `except() exempted this path or a some() branch let the request through without it. ` +
      `Adjust the exemption, or mark the route public: true / remove its auth: declaration ` +
      `if it is meant to be open. See https://daloyjs.dev/docs/security/boot-guards.`;
    if (this.isProduction()) {
      this.log.error({ event: "auth.not_enforced", route }, message);
      throw new InternalError(message);
    }
    if (!this.unenforcedAuthWarned.has(route)) {
      this.unenforcedAuthWarned.add(route);
      this.log.warn({ event: "auth.not_enforced", route }, message);
    }
  }

  /**
   * Called by `serve()` on Node, Bun and Deno when they start. Installs the
   * development `Host` allowlist (localhost, `*.localhost`, IP literals) when
   * the App set no `allowedHosts` and the environment is positively
   * development (`env: "development"`, or no `env`, `production` not `true`
   * and `NODE_ENV=development`). That is the DNS-rebinding exposure: a dev
   * server a browser can reach. Production and unknown environments are left
   * alone, so a deploy is never refused on a guess.
   * @internal
   */
  [APP_LISTENER_DEV_HOSTS](): void {
    if (this.hostMatcher !== undefined) return;
    const env = this.options.env;
    const development =
      env !== undefined
        ? env === "development"
        : this.options.production !== true && readNodeEnv() === "development";
    if (development) this.hostMatcher = isDevDefaultHost;
  }

  /**
   * Log each boot-guard violation once when the environment is indeterminate,
   * so a deploy without `NODE_ENV` cannot skip the refusals silently.
   */
  private warnIndeterminateBootGuards(issues: readonly SecureConfigIssue[]): void {
    for (const issue of issues) {
      const key = `${issue.code} ${issue.route}`;
      if (this.indeterminateGuardWarnings.has(key)) continue;
      this.indeterminateGuardWarnings.add(key);
      this.log.warn(
        { event: "secure_defaults.env_indeterminate", guard: issue.code, route: issue.route },
        `No recognized environment signal (env / production / NODE_ENV of development, test or ` +
        `production), so this production refusal is not ` +
        `enforced: ${issue.message} Set app({ env: "production" }) (or NODE_ENV=production) ` +
        `to enforce it, or app({ env: "development" }) to silence this warning.`,
      );
    }
  }

  /**
   * Evaluate every boot guard against the registered routes without throwing.
   * Order and messages match the refusals, which throw the first entry.
   */
  private collectBootGuardIssues(): SecureConfigIssue[] {
    const issues: SecureConfigIssue[] = [];
    const add = (
      code: SecureConfigIssue["code"],
      r: { method: string; path: string },
      message: string,
    ): void => {
      issues.push({ code, route: `${r.method} ${r.path}`, message });
    };
    const markers = this.routeSecurityMarkers;

    // Guard 1: shadow auth — declared `auth:` with nothing enforcing it.
    const shadowAuth = markers.find((r) => r.declaresAuth && !r.hasAuth);
    if (shadowAuth) {
      add(
        "shadow-auth",
        shadowAuth,
        `Route ${shadowAuth.method} ${shadowAuth.path} declares an auth requirement (auth: ...) ` +
        `but no authentication hook is installed in its effective hook chain, so it is advertised ` +
        `as protected while accepting unauthenticated requests. ` +
        `Install an auth middleware (bearerAuth/basicAuth/jwk/httpSignatureAuth/clientCertAuth), ` +
        `wrap a custom auth hook with markAuthHook(...), remove the route's auth: declaration, ` +
        `or pass app({ secureDefaults: false }) to disable this guard. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }

    // Guard 2: unauthenticated MCP tool endpoint.
    const mcpNoAuth = markers.find((r) => r.isMcp && !r.hasAuth);
    if (mcpNoAuth) {
      add(
        "mcp-unauthenticated",
        mcpNoAuth,
        `MCP route ${mcpNoAuth.method} ${mcpNoAuth.path} (from mcpRoutes()) has no authentication ` +
        `hook in its effective hook chain. MCP tools are model-controlled and can trigger side ` +
        `effects, so an unauthenticated endpoint is a high-impact default. ` +
        `Install an auth middleware covering the MCP route (e.g. app.use(bearerAuth({ ... }))), ` +
        `wrap a custom auth hook with markAuthHook(...), pass mcpRoutes(path, handler, { public: true }) ` +
        `to intentionally expose it, or pass app({ secureDefaults: false }) to disable this guard. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }

    // Guard 2b: unauthenticated A2A agent endpoint. Peer agents act on what
    // SendMessage does, so it is guarded exactly like an MCP tool endpoint.
    const a2aNoAuth = markers.find((r) => r.isA2a && !r.hasAuth);
    if (a2aNoAuth) {
      add(
        "a2a-unauthenticated",
        a2aNoAuth,
        `A2A route ${a2aNoAuth.method} ${a2aNoAuth.path} (from a2aRoutes()) has no authentication ` +
        `hook in its effective hook chain. Peer agents can trigger whatever your onMessage handler ` +
        `does, so an unauthenticated agent endpoint is a high-impact default. ` +
        `Install an auth middleware covering the A2A route (e.g. app.use(bearerAuth({ ... }))), ` +
        `wrap a custom auth hook with markAuthHook(...), pass a2aRoutes(path, handler, { public: true }) ` +
        `to intentionally expose it, or pass app({ secureDefaults: false }) to disable this guard. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }

    // Guard 3: responseCache() mounted ahead of tenancy(). The cache partitions
    // on the tenant automatically, but only if the tenant is already in
    // ctx.state when the key is built. Mounted first, it would key every
    // tenant's response identically and serve one tenant's private body to the
    // next caller (CWE-524) — silently, with a normal-looking cache HIT.
    const cacheBeforeTenancy = markers.find((r) => r.cacheBeforeTenancy);
    if (cacheBeforeTenancy) {
      add(
        "cache-before-tenancy",
        cacheBeforeTenancy,
        `Route ${cacheBeforeTenancy.method} ${cacheBeforeTenancy.path} runs responseCache() ` +
        `or idempotency() before tenancy() in its effective hook chain. The stored-response key ` +
        `is built before the tenant is resolved, so every tenant would share one entry and one tenant's response ` +
        `would be served to the next caller (CWE-524 cross-tenant cached-response disclosure). ` +
        `Register tenancy() first — as a global hook (new App({ hooks: tenancy(...) })) or an ` +
        `earlier app.use(...) — so the tenant is in ctx.state before the cache reads it. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }

    // Guard 3b: a stored-response layer mounted ahead of a request budget.
    // `responseCache()` and `idempotency()` both answer from `beforeHandle` and
    // end the hook chain, and `rateLimit()` / `loginThrottle()` enforce from that
    // same phase — so a limiter mounted behind either one never counts the
    // requests it serves. Measured: `rateLimit({ max: 2 })` behind a cache or a
    // replay admitted six of six. `rateLimit` cannot move to `preBody` because
    // its `keyGenerator` is caller-supplied and may read `ctx.state`, so the
    // unsafe order is refused instead.
    const replayBeforeBudget = markers.find((r) => r.replayBeforeBudget !== null);
    if (replayBeforeBudget) {
      add(
        "replay-before-budget",
        replayBeforeBudget,
        `Route ${replayBeforeBudget.method} ${replayBeforeBudget.path} runs ` +
        `${replayBeforeBudget.replayBeforeBudget} before rateLimit() / loginThrottle() in its ` +
        `effective hook chain. Both act from beforeHandle, so a cache hit or an idempotent ` +
        `replay returns a response and ends the chain before the limiter counts the request — ` +
        `the declared budget is never spent on repeat traffic and is effectively unlimited. ` +
        `Register rateLimit() first — as a global hook (new App({ hooks: rateLimit(...) })) or ` +
        `an earlier app.use(...) — so every request is counted before a stored response can ` +
        `short-circuit it. See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }

    // Guard 4: session() + state-changing route without csrf().
    if (this.options.csrf !== "off") {
      const stateChanging = markers.find(
        (r) => isStateChangingMethod(r.method) && r.hasSession && !r.hasCsrf,
      );
      if (stateChanging) {
        add(
          "session-without-csrf",
          stateChanging,
          `session() is registered in the hook chain for a state-changing route ` +
          `(${stateChanging.method} ${stateChanging.path}) but no csrf() hook is installed. ` +
          `Without CSRF protection a browser can be tricked into making authenticated ` +
          `state-changing requests cross-site. ` +
          `Register csrf() via app.use(csrf({ strategy: "fetch-metadata", allowedOrigins: [...] })), ` +
          `or pass app({ csrf: "off" }) to acknowledge that this app is not browser-facing. ` +
          `See https://daloyjs.dev/docs/security/boot-guards.`,
        );
      }
    }

    // Guard 5: clientCertAuth({ header }) without a declared proxy posture.
    // A certificate-identity header is at least as spoofable as
    // X-Forwarded-For — the per-request guard below hard-refuses a spoofed
    // client IP in production — yet the header path stamps a fully
    // authenticated service principal. With no behindProxy / trustProxy:
    // true declaration there is no trusted terminator that strips and
    // replaces those headers, so a directly reachable origin would
    // authenticate attacker-supplied identity.
    // A declared posture that says "no proxy" (`behindProxy: "none"`,
    // `trustProxy: false`) does not license reading identity from proxy
    // headers — it asserts the very topology under which they are forged.
    const mtlsProxyPostureDeclared =
      this.options.trustProxy === true ||
      (this.options.behindProxy !== undefined && this.options.behindProxy !== "none");
    if (this.clientCertHeaderModeNames.size > 0 && !mtlsProxyPostureDeclared) {
      // Name the posture that actually contradicts header mode so the fix is
      // obvious — including when preset: "internal-service" set trustProxy:
      // false implicitly (a mesh sidecar still needs behindProxy declared).
      const posture =
        this.options.behindProxy === "none"
          ? 'app({ behindProxy: "none" }) says no proxy is in front'
          : this.options.trustProxy === false
            ? `app({ trustProxy: false })${
              this.options.preset === "internal-service" ? ' (set by preset: "internal-service")' : ""
            } says no proxy is in front`
            : "the app declares no proxy posture";
      add(
        "mtls-header-without-proxy",
        { method: "GLOBAL", path: "(app.use clientCertAuth)" },
        `clientCertAuth({ header: ... }) is registered but ${posture}. ` +
        `Certificate-identity headers (${[...this.clientCertHeaderModeNames].join(", ")}) are ` +
        `client-controllable on any path that does not traverse a terminator which strips and ` +
        `replaces them after verification, so the mTLS check would authenticate a forged ` +
        `identity. Declare the topology with app({ behindProxy: { hops: 1 } | { cidrs: [...] } }) (or ` +
        `app({ trustProxy: true }) when every request provably traverses a proxy you control), ` +
        `or drop header mode and let the adapter attach the native TLS peer certificate. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }
    return issues;
  }

  /**
   * Name of the first spoofable forwarded / certificate-identity header the
   * request carries while no proxy posture is declared, or `undefined` when
   * the request may proceed. Shared by the HTTP dispatcher and the adapters'
   * WebSocket upgrade paths so the two cannot drift.
   *
   * @param headers - Anything with a `has(lowercaseName)` test; a `Headers`
   *   object is passed as-is so the HTTP path allocates nothing.
   */
  private untrustedProxyHeader(headers: { has(name: string): boolean }): string | undefined {
    if (this.options.secureDefaults === false) return undefined;
    if (this.options.trustProxy !== undefined) return undefined;
    // `behindProxy` is the declarative successor — when supplied,
    // the framework already knows how to interpret forwarded headers and
    // the legacy unconfigured-proxy guard is satisfied.
    if (this.options.behindProxy !== undefined) return undefined;
    // Same risk-register clause as the session/CSRF guard: only enforce
    // in production. Dev/CI surfaces routinely test forwarded headers
    // without configuring a reverse-proxy posture.
    if (!this.isProduction()) return undefined;
    let found: string | undefined;
    for (const name of SPOOFABLE_PROXY_HEADERS) {
      if (headers.has(name)) {
        found = name;
        break;
      }
    }
    // Operator-configured structured certificate-identity header names (and a
    // renamed XFCC header) registered through clientCertAuth({ header }) are
    // refused identically. Checked separately so the common path never
    // allocates: the Set is empty unless header-mode mTLS is in use.
    if (found === undefined && this.clientCertHeaderModeNames.size > 0) {
      for (const name of this.clientCertHeaderModeNames) {
        if (headers.has(name)) {
          found = name;
          break;
        }
      }
    }
    return found;
  }

  /**
   * Apply the spoofed-proxy-header refusal to a WebSocket upgrade, which
   * bypasses the HTTP dispatcher. Without it, a `beforeUpgrade` hook (or an
   * IP-keyed guard on the upgrade) could act on a client-supplied
   * `X-Forwarded-For` that the same app refuses on every HTTP route.
   *
   * @param headers - The upgrade request's headers, or anything with a
   *   `has(lowercaseName)` test.
   * @returns `true` when the upgrade must be refused.
   * @internal
   */
  isUpgradeProxyHeaderRefused(headers: { has(name: string): boolean }): boolean {
    const found = this.untrustedProxyHeader(headers);
    if (found === undefined) return false;
    if (!this.trustProxyWarned) {
      this.trustProxyWarned = true;
      this.log.warn(
        { event: "trust-proxy.unconfigured", header: found },
        `WebSocket upgrade carried ${found} but app({ behindProxy }) is unset; refusing to honour spoofable proxy headers. ` +
        PROXY_FIX_HINT,
      );
    }
    return true;
  }

  /**
   * Per-request guard for spoofed proxy headers. When the App was
   * constructed without an explicit {@link AppOptions.trustProxy} value
   * and a request arrives carrying a spoofable forwarded / client-IP header
   * (`X-Forwarded-*`, `X-Real-IP`, or a vendor header like `CF-Connecting-IP`,
   * `Fly-Client-IP`, `True-Client-IP`) or a spoofable certificate-identity
   * header (`X-Forwarded-Client-Cert` plus any structured header names
   * registered via `clientCertAuth({ header })`), refuse to
   * dispatch it: the rate limiter, audit log, request-id propagation, and
   * mTLS identity would otherwise honour attacker-supplied values. Returns a
   * structured `500 problem+json` so the failure is loud at the network
   * boundary.
   * Disabled when `secureDefaults: false` or when `trustProxy` is set to
   * `true` or `false` explicitly.
   */
  private assertTrustProxyConfigured(request: Request): void {
    const found = this.untrustedProxyHeader(request.headers);
    if (!found) return;
    if (!this.trustProxyWarned) {
      this.trustProxyWarned = true;
      this.log.warn(
        { event: "trust-proxy.unconfigured", header: found },
        `Request carried ${found} but app({ behindProxy }) is unset; refusing to honour spoofable proxy headers. ` +
        PROXY_FIX_HINT,
      );
    }
    const refusal = new InternalError(
      `Refusing to dispatch request: ${found} header is present but app({ behindProxy }) is unconfigured. ` +
      `Honouring a spoofable forwarded header would let a client forge its source IP for the rate ` +
      `limiter, audit log, and request-id propagation. ` +
      PROXY_FIX_HINT,
    );
    // Every refused request throws from this one line, so the stack is
    // identical each time and names framework internals rather than anything
    // an operator can act on. Keep the 500 and keep a line per request — the
    // refusal must stay visible — but drop the stack, so a client cannot
    // multiply the bytes it pushes into the error tier by replaying the header.
    // The actionable message is logged once per process by the warn above.
    (refusal as unknown as Record<PropertyKey, unknown>)[OMIT_STACK_IN_LOG] =
      true;
    throw refusal;
  }

  /**
   * Resolve the {@link AppOptions.docs} option and, when enabled, register
   * the `/openapi.json` + `/docs` routes. Called once during construction so
   * the routes appear in `app.routes` for introspection and so the spec
   * served at runtime includes every route registered afterwards (the spec
   * is generated lazily inside the request handler).
   */
  private maybeMountDocs(): void {
    const raw = this.options.docs;
    if (raw === undefined || raw === false) return;

    let resolvedOpts: DocsRouteOptions;
    if (raw === true) {
      resolvedOpts = {};
    } else if (raw === "auto") {
      if (this.isProduction()) return;
      resolvedOpts = {};
    } else {
      // object form
      const enabled = raw.enabled ?? "auto";
      if (enabled === false) return;
      if (enabled === "auto" && this.isProduction()) return;
      resolvedOpts = raw;
    }

    this.mountDocs(resolvedOpts);
  }

  /**
   * Register a framework-owned route (docs, AsyncAPI, probes, metrics, CSP
   * reports). These never read user decorations, so they do not count toward
   * the {@link decorate} "routes registered before the first decoration" refusal.
   */
  private frameworkRoute(def: any): void {
    const captured = this.routesCapturedNoDecorations;
    this.route(def);
    this.routesCapturedNoDecorations = captured;
  }

  private mountDocs(opts: DocsRouteOptions): void {
    if (this.isProduction()) {
      this.log.warn(
        { event: "docs.public_in_production" },
        "API docs (/docs, /openapi.json) are mounted in production and public: anyone can read the " +
        "full route map. Fine for a public API; otherwise drop docs in production or put auth in front.",
      );
    }
    const openapiPath = (opts.openapiPath ?? "/openapi.json") as PathString;
    const openapiYamlPath =
      opts.openapiYamlPath === false
        ? null
        : ((opts.openapiYamlPath ?? "/openapi.yaml") as PathString);
    const docsPath = (opts.path ?? "/docs") as PathString;
    const ui = opts.ui ?? "scalar";
    const tags = opts.tags ?? ["Docs"];

    // Keep docs generation purely web-standard. Host metadata is explicit so
    // edge bundlers never need to resolve or stub `node:fs` from the core.
    const resolveInfo = (): OpenAPIInfo => {
      const fromOpenapi = this.options.openapi?.info ?? {};
      const title = fromOpenapi.title ?? this.options.title ?? "DaloyJS API";
      const version = fromOpenapi.version ?? this.options.version ?? "0.0.0";
      const description = fromOpenapi.description ?? this.options.description;
      return description ? { title, version, description } : { title, version };
    };

    // The document depends only on the (append-only) route table and on
    // options fixed at mount time, so cache it and rebuild only when a route
    // has been registered since. Regenerating on every GET let any caller of
    // the public `/openapi.json` / `/openapi.yaml` routes force a full walk of
    // every route schema per request. Callers get a fresh deep copy so a
    // mutating hook can never alter the cached document.
    let cachedDoc: { routeCount: number; doc: Record<string, unknown>; yaml?: string } | undefined;
    const cachedDocument = (): { routeCount: number; doc: Record<string, unknown>; yaml?: string } => {
      const routeCount = this.routes.length;
      if (cachedDoc === undefined || cachedDoc.routeCount !== routeCount) {
        cachedDoc = { routeCount, doc: generateUncached() };
      }
      return cachedDoc;
    };
    const generate = async (): Promise<Record<string, unknown>> =>
      structuredClone(cachedDocument().doc);
    const generateYaml = (): string => {
      const entry = cachedDocument();
      return (entry.yaml ??= openapiToYAML(entry.doc));
    };
    const generateUncached = (): Record<string, unknown> =>
      generateOpenAPI(this, {
        info: resolveInfo(),
        ...(this.options.openapi?.servers
          ? { servers: this.options.openapi.servers }
          : {}),
        ...(this.options.openapi?.securitySchemes
          ? { securitySchemes: this.options.openapi.securitySchemes }
          : {}),
        ...(this.options.openapi?.webhooks
          ? { webhooks: this.options.openapi.webhooks }
          : {}),
      });

    this.frameworkRoute({
      public: true,
      method: "GET",
      path: openapiPath,
      operationId: "getOpenAPIDocument",
      ...(tags.length ? { tags } : {}),
      summary: "OpenAPI 3.1 document",
      // Framework-owned body (the generated spec document); the missing
      // schema is intentional, not an OWASP API3 leak risk.
      acknowledgeNoResponseBodySchema: true,
      responses: {
        200: { description: "OpenAPI 3.1 document for this application." },
      },
      handler: async () => ({
        status: 200 as const,
        body: await generate(),
      }),
    });

    if (openapiYamlPath) {
      this.frameworkRoute({
        public: true,
        method: "GET",
        path: openapiYamlPath,
        operationId: "getOpenAPIDocumentYaml",
        ...(tags.length ? { tags } : {}),
        summary: "OpenAPI 3.1 document (YAML)",
        acknowledgeNoResponseBodySchema: true,
        responses: {
          200: {
            description: "OpenAPI 3.1 document for this application, in YAML.",
          },
        },
        handler: async () => ({
          status: 200 as const,
          body: generateYaml(),
          headers: {
            // text/yaml + inline disposition so browsers render it in the
            // viewport instead of triggering a file download (the behaviour
            // of application/yaml in Chrome / Firefox / Safari).
            "content-type": "text/yaml; charset=utf-8",
            "content-disposition": "inline",
            "x-content-type-options": "nosniff",
          },
        }),
      });
    }

    // Redoc builds a Web Worker from a `blob:` URL, which the strict docs CSP
    // would otherwise block; grant `worker-src 'self' blob:` for that UI only
    // (unless the caller explicitly overrode it). Scalar / Swagger UI keep the
    // tighter default. The policy is deterministic from `ui` + `opts.csp`, so
    // compute it once at mount time instead of per request.
    const docsConnectOrigins = [
      ...(opts.csp?.connectOrigins ?? []),
      ...serverConnectOrigins(this.options.openapi?.servers),
    ];
    const docsCsp = docsContentSecurityPolicy({
      ...(ui === "redoc"
        ? { ...opts.csp, allowBlobWorkers: opts.csp?.allowBlobWorkers ?? true }
        : opts.csp),
      ...(docsConnectOrigins.length
        ? { connectOrigins: docsConnectOrigins }
        : {}),
    });

    this.frameworkRoute({
      public: true,
      method: "GET",
      path: docsPath,
      operationId: "getDocsUI",
      ...(tags.length ? { tags } : {}),
      summary: "Interactive API reference",
      acknowledgeNoResponseBodySchema: true,
      responses: {
        200: { description: "Interactive API documentation UI." },
      },
      handler: async () => {
        const title = opts.title ?? resolveInfo().title;
        const html =
          ui === "swagger"
            ? swaggerUiHtml({
              specUrl: openapiPath,
              title,
              configuration: opts.swagger,
              assets: opts.assets,
              auth: opts.auth,
            })
            : ui === "redoc"
              ? redocHtml({
                specUrl: openapiPath,
                title,
                configuration: opts.redoc,
                assets: opts.assets,
                auth: opts.auth,
              })
              : scalarHtml({
                specUrl: openapiPath,
                title,
                configuration: scalarConfigurationWithPreferredAuth(
                  opts.scalar,
                  this.options.openapi?.securitySchemes,
                ),
                assets: opts.assets,
                auth: opts.auth,
              });
        return {
          status: 200 as const,
          body: html,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": docsCsp,
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        };
      },
    });
  }

  /**
   * Resolve {@link AppOptions.asyncapi} and, when enabled, mount the AsyncAPI
   * JSON / YAML / UI routes. Called once during construction; the document is
   * generated lazily so `app.ws()` routes registered afterwards are included.
   */
  private maybeMountAsyncAPI(): void {
    const raw = this.options.asyncapi;
    if (raw === undefined || raw === false) return;

    let resolvedOpts: AsyncAPIRouteOptions;
    if (raw === true) {
      resolvedOpts = {};
    } else if (raw === "auto") {
      if (this.isProduction()) return;
      resolvedOpts = {};
    } else {
      const enabled = raw.enabled ?? "auto";
      if (enabled === false) return;
      if (enabled === "auto" && this.isProduction()) return;
      resolvedOpts = raw;
    }

    this.mountAsyncAPI(resolvedOpts);
  }

  /**
   * Register the `/asyncapi.json`, `/asyncapi.yaml`, and `/asyncapi` (UI)
   * routes. The WebSocket-channel counterpart to {@link App.mountDocs} — same
   * lazy-generation, CDN-hosted-UI, SRI/CSP-hardened posture.
   */
  private mountAsyncAPI(opts: AsyncAPIRouteOptions): void {
    if (this.isProduction()) {
      this.log.warn(
        { event: "asyncapi.public_in_production" },
        "AsyncAPI docs (/asyncapi, /asyncapi.json) are mounted in production and public: anyone can read the " +
        "full WebSocket channel map. Fine for a public API; otherwise drop asyncapi in production or put auth in front.",
      );
    }
    const jsonPath = (opts.jsonPath ?? "/asyncapi.json") as PathString;
    const yamlPath =
      opts.yamlPath === false
        ? null
        : ((opts.yamlPath ?? "/asyncapi.yaml") as PathString);
    const uiPath = (opts.path ?? "/asyncapi") as PathString;
    const tags = opts.tags ?? ["AsyncAPI"];

    const resolveInfo = (): AsyncAPIInfo => {
      const fromOpenapi = this.options.openapi?.info ?? {};
      const title = fromOpenapi.title ?? this.options.title ?? "DaloyJS API";
      const version = fromOpenapi.version ?? this.options.version ?? "0.0.0";
      return { title, version };
    };

    const servers = opts.servers ?? this.asyncapiServersFromOpenAPI();

    // Same caching contract as mountDocs(): the document depends only on the
    // add-only WebSocket registry and mount-time options, so rebuild it only
    // after a new ws() route, and hand each caller a deep copy.
    let cachedDoc: { wsCount: number; doc: Record<string, unknown>; yaml?: string } | undefined;
    const cachedDocument = (): { wsCount: number; doc: Record<string, unknown>; yaml?: string } => {
      const wsCount = this.webSocketRoutes.size;
      if (cachedDoc === undefined || cachedDoc.wsCount !== wsCount) {
        cachedDoc = {
          wsCount,
          doc: generateAsyncAPI(this, {
            info: resolveInfo(),
            ...(servers ? { servers } : {}),
          }),
        };
      }
      return cachedDoc;
    };
    const generate = async (): Promise<Record<string, unknown>> =>
      structuredClone(cachedDocument().doc);

    this.frameworkRoute({
      public: true,
      method: "GET",
      path: jsonPath,
      operationId: "getAsyncAPIDocument",
      ...(tags.length ? { tags } : {}),
      summary: "AsyncAPI 3.0 document",
      // Framework-owned bodies on the AsyncAPI surface, like mountDocs above.
      acknowledgeNoResponseBodySchema: true,
      responses: {
        200: {
          description:
            "AsyncAPI 3.0 document for this application's WebSocket channels.",
        },
      },
      handler: async () => ({ status: 200 as const, body: await generate() }),
    });

    if (yamlPath) {
      this.frameworkRoute({
        public: true,
        method: "GET",
        path: yamlPath,
        operationId: "getAsyncAPIDocumentYaml",
        ...(tags.length ? { tags } : {}),
        summary: "AsyncAPI 3.0 document (YAML)",
        acknowledgeNoResponseBodySchema: true,
        responses: {
          200: {
            description: "AsyncAPI 3.0 document for this application, in YAML.",
          },
        },
        handler: async () => ({
          status: 200 as const,
          body: (() => {
            const entry = cachedDocument();
            return (entry.yaml ??= asyncapiToYAML(entry.doc));
          })(),
          headers: {
            "content-type": "text/yaml; charset=utf-8",
            "content-disposition": "inline",
            "x-content-type-options": "nosniff",
          },
        }),
      });
    }

    const uiCsp = docsContentSecurityPolicy(opts.csp);

    this.frameworkRoute({
      public: true,
      method: "GET",
      path: uiPath,
      operationId: "getAsyncAPIUI",
      ...(tags.length ? { tags } : {}),
      summary: "Interactive AsyncAPI reference",
      acknowledgeNoResponseBodySchema: true,
      responses: {
        200: { description: "Interactive AsyncAPI documentation UI." },
      },
      handler: async () => {
        const title = opts.title ?? (await resolveInfo()).title;
        const html = asyncapiHtml({
          specUrl: jsonPath,
          title,
          ...(opts.configuration ? { configuration: opts.configuration } : {}),
          ...(opts.assets ? { assets: opts.assets } : {}),
        });
        return {
          status: 200 as const,
          body: html,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": uiCsp,
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        };
      },
    });
  }

  /**
   * Best-effort conversion of the OpenAPI `servers` array into AsyncAPI's
   * name-keyed server map, so an app that already declares HTTP servers gets
   * sensible AsyncAPI servers for free. Returns `undefined` when none apply.
   */
  private asyncapiServersFromOpenAPI():
    Record<string, AsyncAPIServer> | undefined {
    const servers = this.options.openapi?.servers;
    if (!servers || servers.length === 0) return undefined;
    const out: Record<string, AsyncAPIServer> = {};
    servers.forEach((srv, i) => {
      try {
        const u = new URL(srv.url);
        const host = u.host || u.pathname;
        // Map http(s) → ws(s); leave other schemes as-is minus the trailing ":".
        const scheme = u.protocol.replace(/:$/, "");
        const protocol =
          scheme === "https" ? "wss" : scheme === "http" ? "ws" : scheme;
        out[`server${i + 1}`] = { host, protocol };
      } catch {
        /* skip malformed server URLs */
      }
    });
    return Object.keys(out).length > 0 ? out : undefined;
  }

  // ---------- registration ----------

  /**
   * Register a single route on the application.
   *
   * The supplied {@link RouteDefinition} is the **single source of truth**
   * for that endpoint — routing, request/response validation, OpenAPI
   * documentation, and the typed client SDK all derive from this one call.
   * Generic parameters are inferred from `path`, `method`, `request`, and
   * `responses`; you should rarely need to specify them explicitly.
   *
   * For a single route, prefer the shorter method shorthand
   * (`app.get(path, contract, handler)`, `app.post(...)`, and so on). Use
   * `route()` for reusable `defineRoute()` contracts, `OPTIONS` routes, or
   * route objects built elsewhere.
   *
   * @example
   * ```ts
   * app.route({
   *   method: "POST",
   *   path: "/books",
   *   operationId: "createBook",
   *   request: { body: z.object({ title: z.string().min(1) }) },
   *   responses: { 201: { description: "Created" } },
   *   handler: ({ body }) => ({ status: 201, body: { id: "1", title: body.title } }),
   * });
   * ```
   *
   * The return type widens `Routes` with the freshly-registered route so
   * that chained registration (`new App().route(a).route(b)`) accumulates a
   * precise tuple. The typed client (`createClient(app)`) consumes that tuple
   * to expose a method per `operationId` with parameters and responses
   * inferred from the route's own schemas. Non-chained calls
   * (`app.route(a); app.route(b);`) keep the variable's original type, so
   * chain the calls when you want the inferred client surface.
   *
   * @param def - The route definition.
   * @returns This `App` instance (widened with the new route) for chaining.
   */
  route<
    P extends PathString,
    M extends HttpMethod,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    def: RouteDefinition<P, M, Req, Res> & { operationId?: Op },
  ): App<
    AppendRoute<Routes, RouteDefinition<P, M, Req, Res> & { operationId: Op }>
  > {
    // Refuse non-canonical HTTP methods at runtime.
    // The TypeScript `HttpMethod` union already constrains the public
    // surface, but an unsafe cast (or a runtime caller in plain JS)
    // could bypass it. Closes the "framework silently routes WebDAV /
    // TRACE / CONNECT" class of bypass-via-extended-method bugs at the
    // framework boundary.
    if (!CANONICAL_HTTP_METHODS.has(def.method as HttpMethod)) {
      throw new Error(
        `app.route(): HTTP method "${String(def.method)}" is not on ` +
        `the RFC 7231 + RFC 5789 allowlist. Allowed: ` +
        `${[...CANONICAL_HTTP_METHODS].join(", ")}. Custom methods ` +
        `(TRACE, CONNECT, WebDAV verbs, etc.) bypass the strict ` +
        `Content-Type, body-on-GET, and TRACE/CONNECT refusal ` +
        `defaults and are not supported.`,
      );
    }
    if (def.hooks) this.assertSecureHookConfig(def.hooks);
    const fullPath = joinPath(this.prefix, def.path) as PathString;
    const merged: RouteDefinition<any, any, any, any> = {
      ...def,
      path: fullPath,
      tags: [...(this.groupTags ?? []), ...(def.tags ?? [])],
      auth: def.auth ?? this.groupAuth,
    };
    this.assertRouteAuthPayloadConfig(merged);
    // Normalize an optional RFC 8594 sunset date to a stable IMF-fixdate
    // (HTTP date) string once, at registration time, so the hot response
    // path can emit the `Sunset` header without re-parsing per request and
    // a bad value fails fast rather than silently emitting garbage.
    if (merged.sunset !== undefined) {
      merged.sunset = normalizeSunset(merged.sunset, merged.method, fullPath);
    }
    const routeBodyLimitBytes = routeNumericOption(
      "bodyLimitBytes",
      merged.bodyLimitBytes,
      this.options.bodyLimitBytes,
      merged.method,
      fullPath,
    );
    const routeRequestTimeoutMs = routeNumericOption(
      "requestTimeoutMs",
      merged.requestTimeoutMs,
      this.options.requestTimeoutMs,
      merged.method,
      fullPath,
    );
    const sources: Hooks[] = [...this.groupHooks, def.hooks ?? {}];
    const hooks = mergeHooks(sources);
    const corsOriginAllows = corsOriginAllowsFromHooks(sources);
    const globalHookLayer = this.options.hooks ?? {};
    const mergedHooks = mergeHooks([globalHookLayer, ...sources]);
    const hasFinalizeHook =
      mergedHooks.onSend !== undefined || mergedHooks.onResponse !== undefined;
    const fullCorsOriginAllows = [
      ...corsOriginAllowsFromHooks([globalHookLayer]),
      ...corsOriginAllows,
    ];
    const securityMarkers = securityMarkersFromHooks([
      globalHookLayer,
      ...sources,
    ]);
    // requireAuth: refuse, at registration, a route that nothing authenticates
    // and that is not deliberately public. Hooks are captured here, so the
    // answer cannot change after registration.
    if (
      this.options.requireAuth === true &&
      !securityMarkers.hasAuth &&
      merged.public !== true
    ) {
      throw new Error(
        `app({ requireAuth: true }) refused route ${merged.method} ${merged.path}: no authentication ` +
        `hook is in its effective hook chain. Register auth before this route with ` +
        `app.use(bearerAuth(...) / jwk(...) / basicAuth(...)) or route hooks, wrap a custom check ` +
        `with markAuthHook(...), or mark the route public: true if it is meant to be open. ` +
        `See https://daloyjs.dev/docs/security/boot-guards.`,
      );
    }
    // Capture the decorations of this route's scope at registration time so the
    // dispatch hot path reads the scope-local bag rather than the root app's.
    // `this.decorations` is this scope's own bag (the root's, or the child's
    // copy created in `group()`), so plugin-local decorations never leak to
    // sibling plugins or the root. `undefined` when empty keeps the per-request
    // `Object.assign` skipped for the common no-decoration case.
    const decorations =
      this.decorationsCount === 0 ? undefined : this.decorations;
    if (decorations === undefined) this.routesCapturedNoDecorations = true;
    this.router.add(
      def.method,
      fullPath,
      {
        def: merged,
        hooks,
        mergedHooks,
        hasFinalizeHook,
        corsOriginAllows,
        fullCorsOriginAllows,
        corsDecorate: corsDecoratorFromHooks([globalHookLayer, ...sources]),
        requiresAuthRun:
          (merged.auth !== undefined && merged.auth !== null) ||
          (merged as unknown as Record<PropertyKey, unknown>)[MCP_ROUTE_MARKER] === true ||
          (merged as unknown as Record<PropertyKey, unknown>)[A2A_ROUTE_MARKER] === true ||
          (this.options.requireAuth === true && merged.public !== true),
        decorations,
        bodyLimitBytes: routeBodyLimitBytes,
        requestTimeoutMs: routeRequestTimeoutMs,
      },
      def.operationId,
    );
    // `routes` is statically a readonly tuple so the typed client can infer
    // per-route methods; at runtime it is a growable array, so we push through
    // a mutable view.
    (this.routes as unknown as RouteDefinition<any, any, any, any>[]).push(
      merged,
    );
    // mcpRoutes() hands the App's production signal to its handler so an
    // `env: "production"` App redacts MCP tool errors even without NODE_ENV.
    const mcpProductionHook = (def as unknown as Record<PropertyKey, unknown>)[
      MCP_APP_PRODUCTION_HOOK
    ];
    if (typeof mcpProductionHook === "function") {
      (mcpProductionHook as (production: boolean) => void)(this.isProduction());
    }
    // a2aRoutes() gets the same signal; in production it also refuses a card
    // that advertises a non-HTTPS endpoint (throws here, at registration).
    const a2aProductionHook = (def as unknown as Record<PropertyKey, unknown>)[
      A2A_APP_PRODUCTION_HOOK
    ];
    if (typeof a2aProductionHook === "function") {
      (a2aProductionHook as (production: boolean) => void)(this.isProduction());
    }
    this.routeSecurityMarkers.push({
      method: merged.method,
      path: merged.path,
      ...securityMarkers,
      declaresAuth: merged.auth !== undefined && merged.auth !== null,
      bodyLimitBytes: merged.bodyLimitBytes,
      requestTimeoutMs: merged.requestTimeoutMs,
      isMcp:
        (merged as unknown as Record<PropertyKey, unknown>)[
        MCP_ROUTE_MARKER
        ] === true,
      isA2a:
        (merged as unknown as Record<PropertyKey, unknown>)[
        A2A_ROUTE_MARKER
        ] === true,
    });
    this.resetBootGuardCache();
    return this as unknown as App<
      AppendRoute<Routes, RouteDefinition<P, M, Req, Res> & { operationId: Op }>
    >;
  }

  /**
   * Register a literal tuple of independently defined route contracts.
   *
   * Unlike repeated statements against an already-declared `App` variable,
   * this method returns an App whose route tuple includes every supplied
   * contract. That preserves the exact no-codegen client surface across route
   * files and feature modules.
   *
   * @param definitions - Readonly literal tuple of route definitions.
   * @returns This App instance widened with every supplied route contract.
   * @since 1.0.0
   */
  registerRoutes<
    const Added extends readonly RouteDefinition<any, any, any, any>[],
  >(definitions: Added): App<AppendRoutes<Routes, Added>> {
    for (const definition of definitions) this.route(definition);
    return this as unknown as App<AppendRoutes<Routes, Added>>;
  }

  /**
   * Register a contract-backed `GET` route with validation and typed responses.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  get<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "GET", Req, Res, Op>,
    handler: RouteDefinition<P, "GET", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "GET", Req, Res, Op>>>;
  get(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("GET", path, options, handler);
  }

  /**
   * Register a contract-backed `POST` route with validation and typed responses.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  post<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "POST", Req, Res, Op>,
    handler: RouteDefinition<P, "POST", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "POST", Req, Res, Op>>>;
  post(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("POST", path, options, handler);
  }

  /**
   * Register a contract-backed `PUT` route with validation and typed responses.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  put<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "PUT", Req, Res, Op>,
    handler: RouteDefinition<P, "PUT", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "PUT", Req, Res, Op>>>;
  put(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("PUT", path, options, handler);
  }

  /**
   * Register a contract-backed `PATCH` route with validation and typed responses.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  patch<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "PATCH", Req, Res, Op>,
    handler: RouteDefinition<P, "PATCH", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "PATCH", Req, Res, Op>>>;
  patch(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("PATCH", path, options, handler);
  }

  /**
   * Register a contract-backed `DELETE` route with typed response statuses.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  delete<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "DELETE", Req, Res, Op>,
    handler: RouteDefinition<P, "DELETE", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "DELETE", Req, Res, Op>>>;
  delete(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("DELETE", path, options, handler);
  }

  /**
   * Register an explicit contract-backed `HEAD` route.
   * @param path - Literal route path.
   * @param options - Route schemas, responses, metadata, hooks, and security.
   * @param handler - Handler contextually typed from the contract options.
   * @returns This App widened with the registered route.
   * @since 1.0.0
   */
  head<
    const P extends PathString,
    Req extends RequestSchemas | undefined,
    Res extends ResponsesMap,
    const Op extends string | undefined = undefined,
  >(
    path: P,
    options: ShorthandOptions<P, "HEAD", Req, Res, Op>,
    handler: RouteDefinition<P, "HEAD", Req, Res>["handler"],
  ): App<AppendRoute<Routes, ShorthandRoute<P, "HEAD", Req, Res, Op>>>;
  head(path: PathString, options: unknown, handler: unknown): App<any> {
    return this.addHttpShorthand("HEAD", path, options, handler);
  }

  private addHttpShorthand(
    method: HttpMethod,
    path: PathString,
    options: unknown,
    possibleHandler: unknown,
  ): App<any> {
    if (
      options === null ||
      typeof options !== "object" ||
      typeof possibleHandler !== "function"
    ) {
      throw new TypeError(
        `app.${method.toLowerCase()}(): expected (path, contract, handler); opaque responses require an explicit contract with acknowledgeNoResponseBodySchema: true`,
      );
    }
    const contract = options as Record<string, unknown>;
    return this.route({
      ...contract,
      method,
      path,
      operationId:
        typeof contract.operationId === "string"
          ? contract.operationId
          : inferOperationId(method, path),
      handler: possibleHandler as RouteDefinition["handler"],
    } as RouteDefinition);
  }

  /**
   * Register a WebSocket route. The handler runs when an HTTP client sends an
   * `Upgrade: websocket` request to `path`; the adapter performs the RFC 6455
   * handshake and invokes the lifecycle callbacks. Path params (`/chat/:room`)
   * land on `ctx.params`. The handler shape matches Bun's WebSocket API.
   *
   * App-level hooks and middleware (`app.use`, `rateLimit`, auth hooks, WAF,
   * IP restriction) do **not** run on the upgrade request: put auth and rate
   * limiting in `beforeUpgrade` (see `wsRateLimit`). When `request.body` is
   * declared, inbound messages are JSON-parsed and validated before
   * `message()` runs; failures close the socket with `1003`/`1007`.
   *
   * @param path Route path; `:param` segments land on `ctx.params`.
   * @param handler Lifecycle callbacks plus security and limit options.
   * @returns This app for chaining.
   * @throws {Error} In production under secureDefaults when the route lacks a
   *   `beforeUpgrade` / `allowedOrigins` decision (or their acknowledgements),
   *   or when header-mutating middleware conflicts with the upgrade.
   * @throws {Error} In every environment when `requireAuth: true` or the
   *   enclosing group declares `auth`, unless `beforeUpgrade` is wrapped with
   *   {@link markWebSocketAuth} or the route sets `acknowledgeUnauthenticated: true`.
   * @example `app.ws("/echo", { message(c, d) { c.send(d); } });`
   */
  ws<
    P extends PathString,
    TData = unknown,
    B extends StandardSchemaV1 | undefined = undefined,
  >(
    path: P,
    handler: WebSocketHandler<P, any, TData, B>,
  ): this {
    const fullPath = joinPath(this.prefix, path) as PathString;
    const production = this.isProduction();
    const secureDefaults = this.options.secureDefaults !== false;
    const options = normalizeWebSocketOptions(handler, {
      production,
      secureDefaults,
    });
    // Pre-upgrade authentication boundary. In production under
    // secureDefaults, a WebSocket route must either make an explicit
    // pre-upgrade decision (`beforeUpgrade`) or acknowledge that the route is
    // intentionally public. This prevents accidental auth in `open()` after
    // the 101 response has already committed the connection.
    if (
      production &&
      secureDefaults &&
      handler.beforeUpgrade === undefined &&
      handler.acknowledgeUnauthenticated !== true
    ) {
      throw new Error(
        `app.ws(${JSON.stringify(fullPath)}): production WebSocket routes must ` +
        "authenticate or reject clients before the RFC 6455 upgrade. Add a " +
        "beforeUpgrade hook for authenticated routes, or pass " +
        "{ acknowledgeUnauthenticated: true } for an intentionally public route.",
      );
    }
    // requireAuth / group auth: app and group hooks never run on the upgrade,
    // so neither can authenticate a socket. Refuse, in every environment, a
    // route in that scope unless its beforeUpgrade is auth-marked
    // (markWebSocketAuth) or it is explicitly public.
    if (
      (this.options.requireAuth === true || this.groupAuth !== undefined) &&
      handler.acknowledgeUnauthenticated !== true &&
      !isWebSocketAuthMarked(handler.beforeUpgrade)
    ) {
      throw new Error(
        `app.ws(${JSON.stringify(fullPath)}) refused: ` +
        (this.options.requireAuth === true ? "app({ requireAuth: true })" : "the group's auth declaration") +
        " covers this route, but app and group hooks do not run on WebSocket upgrades. Authenticate " +
        "in beforeUpgrade and wrap it with markWebSocketAuth(...), or pass " +
        "{ acknowledgeUnauthenticated: true } for an intentionally public socket. " +
        "See https://daloyjs.dev/docs/websocket.",
      );
    }
    // Cross-Site WebSocket Hijacking (CSWSH) guard. Storybook's
    // CVE-2026-27148 — and the Cross-Site WebSocket Hijacking class of bug
    // in general — exploits the fact that browsers attach cookies on a WS
    // upgrade no matter which origin opened the connection. A
    // `beforeUpgrade` hook that only checks cookies/JWTs still accepts the
    // attacker's handshake. Refuse-at-registration unless the route either
    // sets an Origin allowlist or explicitly acknowledges the exposure.
    if (
      production &&
      secureDefaults &&
      handler.allowedOrigins === undefined &&
      handler.acknowledgeCrossOriginUpgrade !== true
    ) {
      throw new Error(
        `app.ws(${JSON.stringify(fullPath)}): production WebSocket routes must ` +
        "guard against Cross-Site WebSocket Hijacking (CSWSH). Set " +
        '{ allowedOrigins: "same-origin" } or an explicit origin allowlist, ' +
        "or pass { acknowledgeCrossOriginUpgrade: true } for an intentionally " +
        "public route. See https://daloyjs.dev/docs/websocket " +
        "and CVE-2026-27148 (Storybook) for the attack pattern.",
      );
    }
    // WebSocket post-upgrade header immutability. Once the RFC
    // 6455 101 handshake has been sent, no further response headers can be
    // added by middleware; mounting header-mutating middleware on a path
    // that also matches a WS route is a documented misconfiguration in
    // upstream frameworks. Refuse-at-registration with a structured error
    // naming both the WS route and the conflicting middleware unless the
    // developer explicitly acknowledges the configuration.
    if (handler.acknowledgeHeaderMutatingMiddleware !== true) {
      const conflicts = detectHeaderMutatingMiddleware([
        this.options.hooks ?? {},
        ...this.groupHooks,
      ]);
      if (conflicts.length > 0) {
        throw new Error(
          `app.ws(${JSON.stringify(fullPath)}): ${conflicts.join(", ")} ` +
          "middleware is mounted on a path that matches this WebSocket " +
          "route, but no response headers can be added after the RFC 6455 " +
          "upgrade. Either move the middleware below the WebSocket scope, " +
          "or pass { acknowledgeHeaderMutatingMiddleware: true } after " +
          "confirming the middleware does not run on Upgrade requests.",
        );
      }
    }
    this.webSocketRoutes.add(
      fullPath,
      handler as WebSocketHandler<any, any, any>,
      () => ({ ...this.decorations }),
      options,
    );
    return this;
  }

  /**
   * Register a liveness probe route. Returns `200 {"status":"ok"}` while
   * the process is alive, regardless of plugin readiness. Use this for
   * container orchestrator `livenessProbe` configuration — a failing
   * liveness probe restarts the container.
   *
   * Defaults (secure-by-default):
   *  - path: `/healthz`
  *  - rate-limit: 60 req/min per trusted identity, or a shared global bucket,
  *    in-memory (per-process). Verified-token and rejected requests use
  *    separate budgets so unauthenticated traffic cannot exhaust probe capacity.
   *  - auth: opt-in via `token`. In production with `secureDefaults: true`,
   *    registration refuses to add the route without a `token` unless
   *    `acknowledgeUnauthenticated: true` is set, so an unguarded
   *    healthcheck cannot ship to production by accident.
   *
   * @example
   * ```ts
   * app.healthcheck({ token: process.env.HEALTH_TOKEN! });
   * ```
   *
  * @param opts - Probe path, token, and rate-limit policy.
  * @returns This app for chaining.
  * @throws {Error} If production authentication is missing without acknowledgment.
   * @since 0.18.0
   */
  healthcheck(opts: HealthRouteOptions = {}): this {
    this.registerHealthRoute("healthcheck", opts, () => ({
      status: 200 as const,
      body: { status: "ok" as const },
    }));
    return this;
  }

  /**
   * Register a readiness probe route. Returns `200 {"status":"ready"}`
   * once every async plugin has resolved, the app is not draining, and
   * every dependency check in {@link ReadinessCheckOptions.checks} passes.
   * Returns `503` otherwise. Use this for container orchestrator
   * `readinessProbe` configuration — a failing readiness probe removes
   * the pod from load-balancer rotation without restarting it.
   *
   * Dependency checks (since 1.13.0) run concurrently, each with its own
   * timeout and `AbortSignal`. The `503` body is the same whichever check
   * failed, so an unauthenticated probe never reveals which dependency is
   * down; the failing check's name and error are logged instead.
   *
   * Defaults match {@link App.healthcheck} (path defaults to `/readyz`).
   *
   * @example
   * ```ts
   * app.readinesscheck({
   *   token: process.env.HEALTH_TOKEN!,
   *   checks: { db: (signal) => pool.query({ text: "select 1", signal }) },
   *   checkTimeoutMs: 1500,
   * });
   * ```
   *
   * @param opts - Probe path, token, rate-limit policy, and dependency checks.
   * @returns This app for chaining.
   * @throws {Error} If production authentication is missing without acknowledgment,
   *   or if `checks` / `checkTimeoutMs` are malformed.
   * @since 0.18.0
   */
  readinesscheck(opts: ReadinessCheckOptions = {}): this {
    const checks = validateReadinessChecks(opts.checks);
    const timeoutMs = opts.checkTimeoutMs ?? 2000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new Error("readinesscheck(): checkTimeoutMs must be an integer between 1 and 60000.");
    }
    const notReady = {
      status: 503 as const,
      body: { status: "not-ready" as const },
      headers: { "retry-after": "5" },
    };
    this.registerHealthRoute("readinesscheck", opts, async () => {
      if (
        this.draining ||
        this.pendingPlugins.size > 0 ||
        this.pluginBootError.failed
      ) {
        return notReady;
      }
      if (checks.length > 0 && !(await this.runReadinessChecks(checks, timeoutMs))) {
        return notReady;
      }
      return {
        status: 200 as const,
        body: { status: "ready" as const },
      };
    });
    return this;
  }

  /**
   * Run every readiness check concurrently; `true` only if all pass.
   * Never throws: a throwing, rejecting, `false`-returning, or timed-out
   * check is logged and counted as a failure.
   */
  private async runReadinessChecks(
    checks: ReadonlyArray<readonly [string, ReadinessCheck]>,
    timeoutMs: number,
  ): Promise<boolean> {
    const outcomes = await Promise.all(
      checks.map(async ([name, check]) => {
        const controller = new AbortController();
        // Start the check, and observe its rejection right away: if the
        // timeout wins the race, a later rejection must not surface as an
        // unhandledRejection (which crashes production apps).
        const run = Promise.resolve().then(() => check(controller.signal));
        run.catch(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<typeof READINESS_CHECK_TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(READINESS_CHECK_TIMED_OUT), timeoutMs);
        });
        try {
          const result = await Promise.race([run, timedOut]);
          if (result === READINESS_CHECK_TIMED_OUT) {
            controller.abort(new DOMException("Readiness check timed out", "TimeoutError"));
            this.log.warn(
              { event: "readiness.check_failed", check: name, reason: "timeout", timeoutMs },
              `readiness check "${name}" timed out after ${timeoutMs}ms`,
            );
            return false;
          }
          if (result === false) {
            this.log.warn(
              { event: "readiness.check_failed", check: name, reason: "returned_false" },
              `readiness check "${name}" returned false`,
            );
            return false;
          }
          return true;
        } catch (err) {
          this.log.warn(
            { event: "readiness.check_failed", check: name, reason: "threw", err },
            `readiness check "${name}" failed`,
          );
          return false;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }),
    );
    return outcomes.every(Boolean);
  }

  /**
   * Register an opt-in, auth-guarded Prometheus / OpenMetrics scrape route
   * and install RED (Rate / Errors / Duration) instrumentation for every
   * route registered **after** this call. The third observability pillar
   * alongside the structured logger and the OpenTelemetry tracer.
   *
   * Exposes, in the Prometheus text exposition format:
   * - `<prefix>http_requests_total{method,route,status}` — request counter,
   * - `<prefix>http_request_duration_seconds{method,route}` — latency histogram,
   * - `<prefix>http_requests_in_flight` — concurrency gauge,
   * - process gauges (resident memory, heap used, uptime) on Node-like runtimes.
   *
   * The scrape route inherits the same hardened posture as
   * {@link App.healthcheck}: optional bearer token compared via
  * {@link timingSafeEqual}, a per-trusted-identity (otherwise global) fixed-window
  * rate limit with separate verified-token and rejected-request budgets, and a
   * refuse-to-boot guard in production (an unauthenticated `/metrics`
   * endpoint leaks internal route names, latency, and traffic volume) unless
   * a token is supplied or `acknowledgeUnauthenticated: true` is passed.
   *
   * Call this **before** registering the routes you want measured — like any
   * `app.use(...)` middleware, the instrumentation only wraps routes added
   * afterwards. Calling it after routes already exist logs a
   * `metrics.late_install` warning listing the uninstrumented paths.
   * Pass `opts.registry` to register custom application metrics that are
   * rendered alongside the built-in HTTP series. Default series names are
   * unprefixed (`http_requests_total`, `process_resident_memory_bytes`);
   * construct the registry with `prefix: "daloy_"` if you want the old
   * names.
   *
   * @param opts - Path, auth, rate-limit, registry, and label configuration.
   * @returns `this` for chaining.
  * @throws {Error} If production authentication is missing without acknowledgment.
   * @since 0.37.0
   */
  metrics(opts: MetricsRouteOptions = {}): this {
    const path = (opts.path ?? "/metrics") as PathString;
    const registry = opts.registry ?? new MetricsRegistry();
    const rateLimitConfig =
      opts.rateLimit === false
        ? null
        : { limit: 60, windowMs: 60_000, ...(opts.rateLimit ?? {}) };
    const token = opts.token;
    // A token is compared with timingSafeEqual, but a short one is still
    // guessable; refuse it in every environment.
    if (token !== undefined && (typeof token !== "string" || token.length < 16)) {
      throw new Error(
        "Probe/metrics token must be a string of at least 16 characters; generate one with " +
        "`openssl rand -base64 24`.",
      );
    }

    // Refuse-to-boot: an unauthenticated metrics scrape in production is a
    // documented info-disclosure surface (route inventory, latency
    // distributions, request volume, process memory). Force an explicit
    // acknowledgement, mirroring app.healthcheck().
    if (
      this.options.secureDefaults !== false &&
      this.isProduction() &&
      token === undefined &&
      opts.acknowledgeUnauthenticated !== true
    ) {
      throw new Error(
        `app.metrics() refused in production: provide opts.token to require ` +
        `Authorization: Bearer <token>, or pass acknowledgeUnauthenticated: true ` +
        `to acknowledge that this scrape endpoint is reachable without credentials.`,
      );
    }

    // Group hooks only wrap routes registered *after* this call. Framework
    // auto-mounts (docs / health / metrics / reporting) are tagged and
    // ignored; anything else already on `this.routes` is a footgun.
    const skipLateTags = new Set([
      "Docs",
      "Observability",
      "Health",
      "Reporting",
    ]);
    const late = this.routes.filter((r) => {
      const tags = r.tags ?? [];
      return !tags.some((t) => skipLateTags.has(t));
    });
    if (late.length > 0) {
      const listed = late.slice(0, 20).map((r) => `${r.method} ${r.path}`);
      this.log.warn(
        {
          event: "metrics.late_install",
          count: late.length,
          routes: listed,
        },
        `app.metrics() was called after ${late.length} route(s) were registered; those routes are not RED-instrumented. Call app.metrics() before app.get/post/...`,
      );
    }

    // Install RED instrumentation as a group hook so it wraps every route
    // registered after this call. Always exclude the scrape path itself, plus
    // any caller-supplied predicate.
    const exclude = (p: string): boolean =>
      p === path || (opts.exclude ? opts.exclude(p) : false);
    this.groupHooks.push(
      httpMetrics({
        registry,
        route: opts.route,
        maxRouteCardinality: opts.maxRouteCardinality,
        buckets: opts.buckets,
        exclude,
      }),
    );
    this._coldPathHooksCache = undefined;

    const buckets = rateLimitConfig ? new Map<string, ProbeBucket>() : null;
    const behindProxy = this.options.behindProxy;

    this.frameworkRoute({
      public: true,
      method: "GET",
      path,
      operationId: "metrics",
      tags: ["Observability"],
      summary: "Prometheus metrics scrape endpoint",
      // Prometheus text exposition rendered by the framework registry.
      acknowledgeNoResponseBodySchema: true,
      handler: async ({ request }: BaseContext<any, any>) => {
        const authMatch = token === undefined ? null : /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
        const tokenAccepted = token !== undefined && authMatch !== null && timingSafeEqual(authMatch[1]!, token);
        if (buckets && rateLimitConfig) {
          const identity = healthRouteKey(request, behindProxy);
          const key = token === undefined ? identity : `${tokenAccepted ? "verified" : "unverified"}\u0000${identity}`;
          const retryAfter = probeRateLimitHit(buckets, key, Date.now(), rateLimitConfig);
          if (retryAfter > 0) throw new TooManyRequestsError(retryAfter);
        }
        if (token !== undefined) {
          if (!authMatch) {
            throw new HttpError(
              401,
              {
                type: "https://daloyjs.dev/errors/unauthorized",
                title: "Unauthorized",
                detail: "Metrics scrape requires a bearer token.",
              },
              { "www-authenticate": 'Bearer realm="metrics"' },
            );
          }
          if (!tokenAccepted) {
            throw new ForbiddenError("Invalid metrics scrape token.");
          }
        }
        return {
          status: 200 as const,
          body: registry.render(),
          headers: {
            "content-type": PROMETHEUS_CONTENT_TYPE,
            "cache-control": "no-store",
          },
        };
      },
      responses: {
        200: { description: "Prometheus metrics exposition." },
        429: { description: "Too many scrape requests." },
      },
    });
    return this;
  }

  /**
   * Register an in-process scheduled task (cron). The first call lazily creates
   * an app-managed {@link Scheduler}, wires it to the app logger, starts it,
   * and registers an `onClose` hook so it is drained on graceful shutdown
   * (in-flight runs are awaited, then aborted if they outlast the shutdown
   * grace period).
   *
   * The schedule is **queue-agnostic** — it runs work in *this* process on a
   * fixed interval or cron expression. Use it for periodic maintenance
   * (cache sweeps, token refresh, reconciliation) rather than as a distributed
   * job queue. Each task is **single-flight**: if a tick fires while the
   * previous run is still in progress, the tick is skipped and counted, so a
   * slow task can never pile up overlapping runs.
   *
   * @example
   * ```ts
   * app.cron({ name: "sweep", cron: "0 * * * *" }, async ({ signal }) => {
   *   await purgeExpiredSessions({ signal });
   * });
   * ```
   *
   * @param def - The task definition. Exactly one of `intervalMs` or `cron`.
   * @param handler - The function to run on each tick.
   * @returns This `App` instance for chaining.
   * @throws {RangeError} on invalid options (see {@link Scheduler.define}).
   * @throws {@link CronParseError} if a `cron` expression is malformed.
   */
  cron(def: TaskDefinition, handler: TaskHandler): this {
    if (this.scheduler === undefined) {
      const scheduler = new Scheduler({
        logger: this.log.child({ component: "scheduler" }),
      });
      this.scheduler = scheduler;
      scheduler.start();
      // Drain the scheduler during the post-drain close phase so periodic
      // work stops cleanly alongside database pools and other resources.
      this.onClose(() => scheduler.stop());
    }
    this.scheduler.define(def, handler);
    return this;
  }

  /**
   * The app-managed {@link Scheduler} backing {@link App.cron}, or `undefined`
   * if no scheduled task has been registered. Exposed for inspection
   * (`getState()` / `list()`) and manual triggering (`runNow()`); the lifecycle
   * is owned by the app.
   */
  get scheduledTasks(): Scheduler | undefined {
    return this.scheduler;
  }

  /**
   * Attach a queue-agnostic background-job queue (and optionally a worker)
   * to this app. Opt-in by design: nothing in `new App()` starts a poll
   * loop, so serverless isolates that only ever *enqueue* never pay for (or
   * accidentally run) a worker.
   *
   * The queue answers *&ldquo;run this work somewhere, eventually&rdquo;* —
   * durable, retried, at-least-once units of `{ name, payload }` that
   * outlive the HTTP request and, with a durable {@link JobStore} adapter,
   * the process itself. This is not a workflow engine: there is no replay,
   * no durable function, no `await sleep("7 days")`.
   *
   * - `startWorker: true` creates a {@link JobWorker} over the same store,
   *   starts it, and registers an `onClose` hook so in-flight jobs are
   *   drained (then aborted past the grace period) on graceful shutdown.
   *   Use it on long-lived Node/Bun/Deno processes only — never on Lambda /
   *   Cloudflare Workers isolates.
   * - {@link MemoryJobStore} under production config logs a high-severity
   *   warning (it is process-local and loses every job on restart); pass
   *   `strictProduction: true` to refuse to boot instead.
   *
   * @example
   * ```ts
   * app.useJobs({
   *   store: new MemoryJobStore(), // production: your Redis/Postgres JobStore
   *   handlers: {
   *     "email.welcome": async ({ job, signal }) => {
   *       await sendEmail(job.payload, { signal });
   *     },
   *   },
   *   startWorker: true,
   * });
   *
   * app.post("/users", contract, async (ctx) => {
   *   const user = await db.insertUser(ctx.body);
   *   await app.jobs!.enqueue({
   *     name: "email.welcome",
   *     payload: { userId: user.id },
   *     idempotencyKey: jobIdempotencyKey({ tenant: ctx.state.tenant, name: "email.welcome", key: user.id }),
   *   });
   *   return { status: 201 as const, body: user };
   * });
   * ```
   *
   * @param opts - Store, optional handlers, worker and queue tuning.
   * @returns This `App` instance for chaining.
   * @throws {@link JobConfigError} when jobs are already configured, when
   *   `startWorker` lacks handlers, or when `strictProduction` rejects a
   *   {@link MemoryJobStore} under production config.
   * @since 1.3.0
   */
  useJobs(opts: {
    store: JobStore;
    handlers?: Record<string, JobHandler<any>>;
    startWorker?: boolean;
    worker?: Omit<JobWorkerOptions, "queue" | "handlers">;
    queue?: Omit<JobQueueOptions, "store">;
    strictProduction?: boolean;
  }): this {
    if (this.jobQueue !== undefined) {
      throw new JobConfigError(
        "invalid_option",
        "app.useJobs() was called twice; jobs are already configured on this app."
      );
    }
    if (opts.store instanceof MemoryJobStore && this.isProduction()) {
      const message =
        "app.useJobs(): MemoryJobStore is not durable — jobs are lost on process restart " +
        "and invisible to other replicas. Supply a shared JobStore (Redis/Postgres/SQS adapter) " +
        "in production, or pass strictProduction: false to keep this warning-only posture.";
      if (opts.strictProduction === true) {
        throw new JobConfigError("invalid_option", message);
      }
      this.log.warn({ event: "jobs.memory_store_production", component: "jobs" }, message);
    }
    const logger = this.log.child({ component: "jobs" });
    const queue = createJobQueue({ store: opts.store, logger, ...opts.queue });
    let worker: JobWorker | undefined;
    if (opts.startWorker === true) {
      const handlers = opts.handlers;
      if (handlers === undefined || Object.keys(handlers).length === 0) {
        throw new JobConfigError(
          "invalid_option",
          "app.useJobs(): startWorker: true requires a non-empty handlers map."
        );
      }
      worker = createJobWorker({
        ...opts.worker,
        queue,
        handlers,
        logger: opts.worker?.logger ?? logger,
      });
      worker.start();
      // Drain the worker during the post-drain close phase so an in-flight
      // job settles (or fails back to the queue) alongside other resources.
      const startedWorker = worker;
      this.onClose(() => startedWorker.stop());
    }
    this.jobQueue = queue;
    this.jobWorkerRef = worker;
    return this;
  }

  /**
   * The {@link JobQueue} attached by {@link App.useJobs}, or `undefined`
   * when jobs are not configured. Route handlers enqueue through this;
   * delivery is at-least-once, so handlers must be idempotent.
   *
   * @since 1.3.0
   */
  get jobs(): JobQueue | undefined {
    return this.jobQueue;
  }

  /**
   * The {@link JobWorker} created by {@link App.useJobs} with
   * `startWorker: true`, or `undefined`. Exposed for inspection
   * (`getState()`) and tests (`runOnce()`); the lifecycle is owned by the app.
   *
   * @since 1.3.0
   */
  get jobWorker(): JobWorker | undefined {
    return this.jobWorkerRef;
  }

  /**
   * Register a cron task whose tick enqueues a job instead of running the
   * side effect in-process. This is the production posture for scheduled
   * work with global side effects (nightly reconciliation, invoice runs):
   * every replica may tick, but the deterministic idempotency key
   * `cron:{taskName}:{floor(scheduledFor / tickGranularity)}` collapses the
   * duplicate enqueues into one job, and exactly one worker claims it.
   *
   * `tickGranularity` is the task's `intervalMs` for interval schedules and
   * one minute for cron expressions (the finest cadence a cron expression
   * can fire), so two replicas ticking the same slot always derive the same
   * key. Use plain {@link App.cron} for process-local maintenance (cache
   * sweeps that must happen in *this* process); use `cronEnqueue` for work
   * that must happen once, cluster-wide, and survive a restart.
   *
   * @example
   * ```ts
   * app.cronEnqueue(
   *   { name: "nightly-reconcile", cron: "0 2 * * *" },
   *   { name: "ops.reconcile", payload: {} },
   * );
   * ```
   *
   * @param def - The task definition (schedule), same shape as {@link App.cron}.
   * @param job - The job to enqueue on each tick. `payload` defaults to
   *   `{ scheduledFor: <ISO time of the tick slot> }`, floored to the same
   *   slot the idempotency key uses so replicas ticking milliseconds apart
   *   enqueue byte-identical payloads and dedupe instead of conflicting.
   * @returns This `App` instance for chaining.
   * @throws {@link JobConfigError} (`store_required`) when called before
   *   {@link App.useJobs} — fail fast at registration, not at the first tick.
   * @since 1.3.0
   */
  cronEnqueue(
    def: TaskDefinition,
    job: { name: string; payload?: unknown; queue?: string; priority?: number }
  ): this {
    const queue = this.jobQueue;
    if (queue === undefined) {
      throw new JobConfigError(
        "store_required",
        "app.cronEnqueue() requires app.useJobs() first: attach a JobStore before scheduling job-producing ticks."
      );
    }
    const granularityMs =
      def.intervalMs !== undefined && def.intervalMs > 0 ? def.intervalMs : 60_000;
    return this.cron(def, async ({ name, scheduledFor }) => {
      const slot = Math.floor(scheduledFor.getTime() / granularityMs);
      await queue.enqueue({
        name: job.name,
        // Derive the default payload from the slot, not the raw tick time:
        // replicas tick a few milliseconds apart, and an identical key with
        // a different payload is a JobIdempotencyConflictError, not a dedup.
        payload:
          job.payload ?? { scheduledFor: new Date(slot * granularityMs).toISOString() },
        ...(job.queue !== undefined ? { queue: job.queue } : {}),
        ...(job.priority !== undefined ? { priority: job.priority } : {}),
        idempotencyKey: `cron:${encodeURIComponent(name)}:${slot}`,
      });
    });
  }

  private registerHealthRoute(
    kind: "healthcheck" | "readinesscheck",
    opts: HealthRouteOptions,
    handler: () => HealthRouteResult | Promise<HealthRouteResult>,
  ): void {
    const isHealth = kind === "healthcheck";
    const defaultPath = (isHealth ? "/healthz" : "/readyz") as PathString;
    const path = (opts.path ?? defaultPath) as PathString;
    const rateLimitConfig =
      opts.rateLimit === false
        ? null
        : { limit: 60, windowMs: 60_000, ...(opts.rateLimit ?? {}) };
    const token = opts.token;
    // A token is compared with timingSafeEqual, but a short one is still
    // guessable; refuse it in every environment.
    if (token !== undefined && (typeof token !== "string" || token.length < 16)) {
      throw new Error(
        "Probe/metrics token must be a string of at least 16 characters; generate one with " +
        "`openssl rand -base64 24`.",
      );
    }

    // Refuse-to-boot: unauthenticated health/ready probes in
    // production are a documented info-disclosure surface (process uptime,
    // plugin-ready transitions, internal hostnames in some shops). Force
    // an explicit acknowledgement.
    if (
      this.options.secureDefaults !== false &&
      this.isProduction() &&
      token === undefined &&
      opts.acknowledgeUnauthenticated !== true
    ) {
      throw new Error(
        `app.${kind}() refused in production: provide opts.token to require ` +
        `Authorization: Bearer <token>, or pass acknowledgeUnauthenticated: true ` +
        `to acknowledge that this probe is reachable without credentials.`,
      );
    }

    const buckets = rateLimitConfig ? new Map<string, ProbeBucket>() : null;
    const behindProxy = this.options.behindProxy;

    this.frameworkRoute({
      public: true,
      method: "GET",
      path,
      operationId: isHealth ? "healthcheck" : "readinesscheck",
      tags: ["Health"],
      summary: isHealth ? "Liveness probe" : "Readiness probe",
      // Framework-serialized probe payload; missing schema is intentional.
      acknowledgeNoResponseBodySchema: true,
      handler: async ({ request }: BaseContext<any, any>) => {
        const authMatch = token === undefined ? null : /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
        const tokenAccepted = token !== undefined && authMatch !== null && timingSafeEqual(authMatch[1]!, token);
        if (buckets && rateLimitConfig) {
          const identity = healthRouteKey(request, behindProxy);
          const key = token === undefined ? identity : `${tokenAccepted ? "verified" : "unverified"}\u0000${identity}`;
          const retryAfter = probeRateLimitHit(buckets, key, Date.now(), rateLimitConfig);
          if (retryAfter > 0) throw new TooManyRequestsError(retryAfter);
        }
        if (token !== undefined) {
          if (!authMatch) {
            throw new HttpError(
              401,
              {
                type: "https://daloyjs.dev/errors/unauthorized",
                title: "Unauthorized",
                detail: "Health probe requires a bearer token.",
              },
              { "www-authenticate": 'Bearer realm="health"' },
            );
          }
          if (!tokenAccepted) {
            throw new ForbiddenError("Invalid health probe token.");
          }
        }
        return handler();
      },
      responses: {
        200: {
          description: isHealth ? "Service is alive." : "Service is ready.",
        },
        503: {
          description: "Service is not ready.",
        },
      },
    });
  }

  /**
   * Register a built-in receiver for CSP / Reporting API
   * violation reports. Accepts `application/csp-report` and
   * `application/reports+json` payloads, rate-limits per IP (defaults: 60
   * req/min), caps body size (default 8 KiB), and forwards parsed reports
   * to {@link CspReportRouteOptions.onReport} (or the structured logger
   * when omitted). Returns `204 No Content` so browsers stop retrying.
   *
   * Combine with `secureHeaders({ reportingEndpoints, reportTo })` to wire
   * the browser to this endpoint. The route is registered as publicly
   * reachable; that is required for the browser
   * Reporting API to send to it.
   *
   */
  cspReportRoute(opts: CspReportRouteOptions = {}): this {
    const path = (opts.path ?? "/__csp-report") as PathString;
    const maxBytes = opts.maxBodyBytes ?? 8192;
    // Refuse a configured cap above 64 KiB so a misconfigured
    // policy cannot turn the receiver into a DoS-via-report-flood amplifier.
    const HARD_MAX = 65536;
    if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > HARD_MAX) {
      throw new Error(
        `cspReportRoute(): maxBodyBytes must be a positive integer <= ${HARD_MAX}.`,
      );
    }
    const rateLimitConfig =
      opts.rateLimit === false
        ? null
        : { limit: 60, windowMs: 60_000, ...(opts.rateLimit ?? {}) };
    const buckets = rateLimitConfig ? new Map<string, ProbeBucket>() : null;
    const behindProxy = this.options.behindProxy;
    const log = this.log;
    // Only log report bodies when explicitly enabled. In
    // production this is opt-in; in development the body is included by
    // default so violations are debuggable.
    const includeReportBody = opts.logCspReportBodies ?? !this.isProduction();

    this.frameworkRoute({
      public: true,
      method: "POST",
      path,
      operationId: "cspReport",
      tags: ["Reporting"],
      summary: "CSP / Reporting API violation receiver",
      handler: async ({ request }: BaseContext<any, any>) => {
        if (buckets && rateLimitConfig) {
          const key = healthRouteKey(request, behindProxy);
          const retryAfter = probeRateLimitHit(buckets, key, Date.now(), rateLimitConfig);
          if (retryAfter > 0) throw new TooManyRequestsError(retryAfter);
        }
        const contentType = (request.headers.get("content-type") ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        if (
          contentType !== "application/csp-report" &&
          contentType !== "application/reports+json"
        ) {
          throw new UnsupportedMediaTypeError(contentType || "<none>", [
            "application/csp-report",
            "application/reports+json",
          ]);
        }
        const rawBytes = await readBodyLimited(request, maxBytes);
        const rawText = new TextDecoder().decode(rawBytes);
        let parsed: unknown;
        try {
          parsed = safeJsonParseLimited(rawText, 1000, 20); // CSP reports are small
        } catch {
          throw new BadRequestError("Invalid JSON report body");
        }
        if (parsed === undefined) {
          throw new BadRequestError("Invalid JSON report body");
        }
        const ip = probeClientIp(request, behindProxy) ?? null;
        const userAgent = request.headers.get("user-agent");
        try {
          if (opts.onReport) {
            await opts.onReport(parsed, { ip, userAgent });
          } else {
            log.warn(
              includeReportBody
                ? { event: "csp.report", ip, userAgent, report: parsed }
                : { event: "csp.report", ip, userAgent },
              "CSP violation report received",
            );
          }
        } catch (err) {
          log.error(
            { err: serializeErr(err), event: "csp.report.sinkFailed" },
            "cspReportRoute onReport sink failed",
          );
        }
        return { status: 204 as const, body: undefined };
      },
      responses: {
        204: { description: "Report accepted." },
        413: { description: "Report body too large." },
        415: { description: "Unsupported content-type." },
        429: { description: "Rate limit exceeded." },
      },
    });
    return this;
  }

  /**
   * Mount a group of routes under a shared prefix with shared tags, hooks,
   * and authentication. The `register` callback receives an encapsulated
   * child `App` whose `route()` calls inherit the prefix and group config.
   * Hooks and tags are merged with any further `app.use(...)` / route-level
   * entries.
   *
   * @example
   * ```ts
   * app.group("/admin", { tags: ["admin"] }, (admin) => {
   *   admin.route({
   *     method: "GET",
   *     path: "/users",
   *     responses: { 200: { description: "OK" } },
   *     handler: () => ({ status: 200, body: [] }),
   *   });
   * });
   * ```
   *
   * @param prefix - Path prefix prepended to every route registered in `register`.
   * @param config - Shared metadata: tags, hooks, and auth requirement.
   * @param register - Callback that registers the grouped routes on the child app.
   * @returns This `App` instance for chaining.
   */
  group(
    prefix: PathString,
    config: { tags?: string[]; hooks?: Hooks; auth?: RouteDefinition["auth"] },
    register: (app: App) => void,
  ): this {
    if (config.hooks) this.assertSecureHookConfig(config.hooks);
    // Child apps share the parent's router/routes/etc. Disable docs auto-mount
    // on the child so it does not re-register the parent's `/openapi.json` and
    // `/docs` routes (which would throw "Duplicate route"). Disable telemetry
    // too: spreading `this.options` would otherwise construct a second pair of
    // OTLP exporters, `unref`'d flush timers, and a duplicate `telemetry.otlp`
    // boot line per group/plugin. The parent's wiring is copied below.
    const child = new App({ ...this.options, docs: false, telemetry: false });
    (child as any).router = this.router;
    (child as any).routes = this.routes;
    (child as any).webSocketRoutes = this.webSocketRoutes;
    (child as any).routeSecurityMarkers = this.routeSecurityMarkers;
    (child as any).bootGuard = this.bootGuard;
    // Security bookkeeping written by assertSecureHookConfig() is read only on
    // the root (boot guards, per-request spoofable-header refusal). Share it so
    // a hook registered inside a group or plugin is seen there too.
    (child as any).clientCertHeaderModeNames = this.clientCertHeaderModeNames;
    (child as any).corsPolicies = this.corsPolicies;
    (child as any).log = this.log;
    (child as any).prefix = joinPath(this.prefix, prefix);
    (child as any).groupHooks = [
      ...this.groupHooks,
      ...(config.hooks ? [config.hooks] : []),
    ];
    (child as any).corsOriginAllows = corsOriginAllowsFromHooks(
      (child as any).groupHooks,
    );
    (child as any).groupTags = [...this.groupTags, ...(config.tags ?? [])];
    (child as any).groupAuth = config.auth ?? this.groupAuth;
    // Encapsulate decorations (Fastify-style): the child gets its OWN bag
    // seeded with a copy of the parent's current decorations. App-level
    // decorations therefore flow inward, while `child.decorate()` mutates only
    // this copy — it never leaks back to the parent or sideways to sibling
    // plugins (each sibling copies the parent bag at its own registration).
    // Routes snapshot this bag in `route()`; the shared reference used before
    // made decorators app-global instead of scoped.
    (child as any).decorations = { ...this.decorations };
    (child as any).decorationsCount = this.decorationsCount;
    (child as any).installedPlugins = this.installedPlugins;
    (child as any).closeHooks = this.closeHooks;
    (child as any).idleConnectionCloseHooks = this.idleConnectionCloseHooks;
    (child as any).pluginInstalledListeners = this.pluginInstalledListeners;
    (child as any).shutdownListeners = this.shutdownListeners;
    (child as any).pendingPlugins = this.pendingPlugins;
    (child as any).pluginBootError = this.pluginBootError;
    (child as any).telemetry = this.telemetry;
    register(child);
    return this;
  }

  /**
   * Attach a hook layer that applies to every route registered **afterwards**.
   *
   * Use this for cross-cutting middleware (CORS, secure headers, auth
   * bouncers). Hooks compose pipeline-style — see {@link Hooks} for ordering.
   *
   * @example
   * ```ts
   * import { secureHeaders, cors } from "@daloyjs/core";
   *
   * app.use(secureHeaders());
   * app.use(cors({ origin: "https://app.example.com", credentials: true }));
   * ```
   *
   * @param hooks - Hook bundle applied to subsequent routes.
  * Secure-header hooks also apply to unmatched routes and early rejections.
   * @returns This `App` instance for chaining.
   */
  use(hooks: Hooks): this {
    // Boot guards: refuse to start when the new hook layer is a
    // known-misconfigured security primitive in production. These checks
    // run synchronously at registration time so the developer sees the
    // failure during boot, not on first request.
    this.assertSecureHookConfig(hooks);

    // If the developer installs their own secureHeaders(), drop the
    // auto-installed instance so the user's overrides win instead of
    // being shadowed (the auto one runs first and the per-header
    // "set only if absent" semantics mean the second installation would be
    // a silent no-op).
    if (
      (hooks as Record<PropertyKey, unknown>)[SECURE_HEADERS_MARKER] === true
    ) {
      const autoIdx = this.groupHooks.findIndex(
        (h) =>
          (h as Record<PropertyKey, unknown>)[AUTO_SECURE_HEADERS_MARKER] ===
          true,
      );
      if (autoIdx >= 0) this.groupHooks.splice(autoIdx, 1);
    }
    this.groupHooks.push(hooks);
    this._coldPathHooksCache = undefined;
    this._globalHooksCache = undefined;
    if ((hooks as Record<PropertyKey, unknown>)[CORS_HOOK_MARKER] === true) {
      this.corsOriginAllows = corsOriginAllowsFromHooks(this.groupHooks);
    }
    this.resetBootGuardCache();
    return this;
  }

  /**
   * Apply an ordered list of plugin extensions to the
   * group-level hook chain. Each extension's `handler` is wrapped into a
   * single-event {@link Hooks} bundle so subsequent route registrations
   * pick it up via the normal hook composition path.
   * @internal
   */
  private applyExtensions(ordered: PluginExtension[]): void {
    for (const ext of ordered) {
      const hooks: Hooks = { [ext.event]: ext.handler } as unknown as Hooks;
      this.groupHooks.push(hooks);
    }
    this._coldPathHooksCache = undefined;
  }

  /**
   * Decorate `ctx.state` with a value available inside every handler and hook.
   *
   * Augment the {@link AppState} interface to type the decoration globally:
   *
   * ```ts
   * declare module "@daloyjs/core" {
   *   interface AppState { db: Database }
   * }
   *
   * app.decorate("db", db);
   *
   * app.get(
   *   "/health",
   *   { responses: { 200: { description: "OK" } } },
   *   ({ state }) => ({ status: 200, body: state.db.ping() }),
   * );
   * ```
   *
   * ### Scoping (Fastify-style encapsulation)
   *
   * Decorations are **scoped to the app instance they are declared on**, and
   * are captured per route at registration time:
   *
   * - Calling `decorate()` on the root app makes the value visible to every
   *   route, including routes inside plugins/groups registered *afterwards*
   *   (app-level decorations flow inward).
   * - Calling `decorate()` on the child app passed to {@link App.register} /
   *   {@link App.group} scopes the value to **that plugin's routes only** — it
   *   does not leak to sibling plugins or back to the root.
   *
   * Each route binds to its scope's decorations when it is registered, so
   * **decorate before registering the routes that consume the value** (the same
   * ordering Fastify requires). Adding a decoration to a scope that already had
   * at least one is picked up by that scope's existing routes. The first
   * decoration added to a scope *after* routes were registered on it could
   * not reach them, so that call throws instead of failing silently.
   *
   * @param key - Property name on `ctx.state`.
   * @param value - Value bound to that property on every request.
   * @param opts - Pass `{ override: true }` to replace an existing decoration (logged as a warning).
   * @returns This `App` instance for chaining.
   * @throws Error if `key` is already decorated and `opts.override` is not `true`.
   * @throws Error if this is the scope's first decoration and routes were
   *   already registered on it (they would never see the value). Decorate
   *   before registering routes; for per-request values, set `ctx.state` in a hook.
   */
  decorate<K extends string, V>(
    key: K,
    value: V,
    opts: { override?: boolean } = {},
  ): this {
    if (
      Object.prototype.hasOwnProperty.call(this.decorations, key) &&
      opts.override !== true
    ) {
      // Namespace-protected decorators. Refuse to silently
      // shadow an existing decoration; emit a once-per-process warn naming
      // both decorators on the explicit-override path.
      throw new Error(
        `decorate(): key "${key}" is already decorated. ` +
        `Pass { override: true } to replace, or rename to avoid the collision.`,
      );
    }
    if (
      opts.override === true &&
      Object.prototype.hasOwnProperty.call(this.decorations, key)
    ) {
      this.log.warn(
        { event: "decorate.override", key },
        `decorate("${key}") replaced an existing decoration.`,
      );
    }
    if (this.decorationsCount === 0 && this.routesCapturedNoDecorations) {
      throw new Error(
        `decorate(): "${key}" is the first decoration on this app scope, but routes were ` +
        `already registered on it and would never see the value. Call decorate() before ` +
        `registering routes (and never inside a per-request fetch/handler wrapper); for a ` +
        `per-request value, set ctx.state in a preBody hook instead.`,
      );
    }
    const hadKey = Object.prototype.hasOwnProperty.call(this.decorations, key);
    this.decorations[key] = value;
    if (!hadKey) this.decorationsCount++;
    return this;
  }

  /**
   * Register a callback to run once during graceful shutdown, **after** all
   * in-flight requests have drained. Use this to close database pools, flush
   * metrics, or release any other long-lived resources.
   *
   * For listeners that need to fire **before** draining starts (e.g. to tell
   * a load balancer the instance is going away), use {@link App.onShutdown}.
   *
   * @param hook - Async or sync cleanup function. Errors are swallowed and logged.
   * @returns This `App` instance for chaining.
   */
  onClose(hook: () => void | Promise<void>): this {
    this.closeHooks.push(hook);
    return this;
  }

  /**
   * Subscribe to plugin install events. The listener fires once per registered
   * plugin, after `register()` (or its returned promise) completes. Useful
   * for observability plugins that want to enumerate everything else that
   * was installed without polluting the route registry.
   */
  onPluginInstalled(
    listener: (info: PluginInstalledEvent) => void | Promise<void>,
  ): this {
    this.pluginInstalledListeners.push(listener);
    return this;
  }

  /**
   * Subscribe to the start of graceful shutdown. Listeners run before
   * in-flight requests drain so observability plugins can flush metrics or
   * publish a "draining" signal to load balancers. Use `onClose()` for
   * post-drain cleanup such as closing pools.
   */
  onShutdown(listener: (info: ShutdownEvent) => void | Promise<void>): this {
    this.shutdownListeners.push(listener);
    return this;
  }

  /**
   * Encapsulated plugin registration (Fastify-style). Receives a child App;
   * routes/hooks declared on the child are scoped to the plugin by default
   * (encapsulation default `local`).
   *
   * Plugin descriptor object fields (since `0.24.0`):
   *
   * - `dependencies: string[]` \u2014 prerequisite plugin names; the framework
   *   refuses-to-boot at registration time when any declared dependency has
   *   not been installed first.
   * - `seed: string` \u2014 differentiator for parameterized instances of the
   *   same plugin. Dedup key becomes `${name}#${seed}`.
   * - `stateful: boolean` \u2014 when `true` AND `name` is absent AND the app is
   *   in production with `secureDefaults` on, registration refuses-to-boot
   *   so silent double-installs of global-state-mutating plugins are caught
   *   loud.
   * - `extensions: [{ event, handler, before?, after? }]` \u2014 declarative
   *   lifecycle-hook ordering with topological-sort + cycle detection.
   *   Refuses-at-registration on cycles.
   */
  register(
    plugin:
      | {
        name?: string;
        seed?: string;
        stateful?: boolean;
        dependencies?: readonly string[];
        extensions?: ReadonlyArray<PluginExtension>;
        register?: (app: App) => void | Promise<void>;
      }
      | ((app: App) => void | Promise<void>),
    config: {
      prefix?: PathString;
      tags?: string[];
      hooks?: Hooks;
      auth?: RouteDefinition["auth"];
    } = {},
  ): this {
    const fn =
      typeof plugin === "function" ? plugin : (plugin.register ?? (() => { }));
    const descriptor = typeof plugin === "function" ? undefined : plugin;
    const name = descriptor?.name;
    const seed = descriptor?.seed;
    const dedupKey = name ? (seed ? `${name}#${seed}` : name) : undefined;
    const dependencies = descriptor?.dependencies ?? [];
    const stateful = descriptor?.stateful ?? false;

    if (
      stateful &&
      !name &&
      this.isProduction() &&
      this.options.secureDefaults !== false
    ) {
      throw new Error(
        "register(): anonymous stateful plugin refused in production. " +
        "Declare { name } (and optional { seed }) so the plugin can be deduplicated.",
      );
    }
    for (const dep of dependencies) {
      if (!this.installedPlugins.has(dep)) {
        throw new Error(
          `register(): plugin ${JSON.stringify(name ?? "<anonymous>")} declares ` +
          `dependency on "${dep}" but no plugin with that name has been registered yet.`,
        );
      }
    }
    if (dedupKey) {
      if (this.installedPlugins.has(dedupKey)) {
        throw new Error(`Plugin "${dedupKey}" already registered`);
      }
      this.installedPlugins.add(dedupKey);
    }
    if (descriptor?.extensions && descriptor.extensions.length > 0) {
      // Topological sort with cycle detection.
      const ordered = topoSortExtensions(descriptor.extensions);
      this.applyExtensions(ordered);
    }
    const prefix = config.prefix ?? ("/" as PathString);
    const event: PluginInstalledEvent = {
      name,
      prefix: joinPath(this.prefix, prefix),
    };
    this.group(prefix, config, (child) => {
      const r = fn(child);
      if (r && typeof (r as Promise<unknown>).then === "function") {
        // Plugin is async - caller should await app.ready().
        this.trackPendingPlugin(
          (r as Promise<unknown>).then(() => this.firePluginInstalled(event)),
        );
      } else {
        // Sync plugin: fire listeners immediately. Any returned promise from a
        // listener is collected so `app.ready()` can await observers too.
        const pending = this.firePluginInstalled(event);
        if (pending) {
          this.trackPendingPlugin(pending);
        }
      }
    });
    return this;
  }

  private trackPendingPlugin(promise: Promise<unknown>): void {
    const tracked = promise.catch((err) => {
      this.pluginBootError.failed = true;
      this.pluginBootError.error = err;
      throw err;
    });
    this.pendingPlugins.add(tracked);
    void tracked
      .finally(() => this.pendingPlugins.delete(tracked))
      .catch(() => { });
  }

  private firePluginInstalled(
    event: PluginInstalledEvent,
  ): Promise<void> | undefined {
    if (this.pluginInstalledListeners.length === 0) return undefined;
    const promises: Array<Promise<unknown>> = [];
    for (const listener of this.pluginInstalledListeners) {
      try {
        const r = listener(event);
        if (r && typeof (r as Promise<unknown>).then === "function") {
          promises.push(
            (r as Promise<unknown>).catch((err) => {
              this.log.error(
                { err, plugin: event.name },
                "onPluginInstalled listener failed",
              );
            }),
          );
        }
      } catch (err) {
        this.log.error(
          { err, plugin: event.name },
          "onPluginInstalled listener failed",
        );
      }
    }
    return promises.length > 0
      ? Promise.all(promises).then(() => undefined)
      : undefined;
  }

  /**
   * Wait until every async plugin registered with {@link App.register} has
   * finished initializing. Call this after `register()` returns and **before**
   * starting the server when any plugin's `register()` returns a `Promise`.
   *
   * Sync plugins also push observer promises here so `await app.ready()` is
   * always safe to call.
   *
   * @example
   * ```ts
   * app.register(metricsPlugin); // async
   * await app.ready();
   * serve(app, { port: 3000 });
   * ```
   *
   * @returns Promise that resolves once all pending plugins have settled.
   */
  ready(): Promise<void> {
    if (this.pluginBootError.failed) {
      return Promise.reject(this.pluginBootError.error);
    }
    if (this.pendingPlugins.size === 0) return Promise.resolve();
    const pending = Array.from(this.pendingPlugins);
    return Promise.all(pending).then(() => undefined);
  }
  /**
   * Web-standard request handler. Accepts a `Request` and returns a `Response`.
   * This is the universal entry point used by every runtime adapter; you may
   * also call it directly from tests, Cloudflare Workers, or any other
   * environment that speaks the Fetch API.
   *
   * During graceful shutdown this rejects new requests with `503` and a
   * `Retry-After: 5` header.
   *
   * @example
   * ```ts
   * // Cloudflare Worker
   * export default { fetch: (req) => app.fetch(req) };
   * ```
   *
   * @param request - A standard `Request` object.
   * @returns A standard `Response`. Errors thrown inside handlers are mapped
   *   to RFC 9457 `application/problem+json` automatically.
   */
  fetch = async (request: Request): Promise<Response> => {
    if (!this.responseBodySchemaAuditDone) {
      this.responseBodySchemaAuditDone = true;
      this.warnMissingResponseBodySchemas();
    }
    const response = await this.dispatch(request);
    // In-flight responses that finish during draining advertise
    // `Connection: close` so HTTP/1.1 load balancers stop re-using the
    // socket for new requests (connection-draining).
    if (this.draining && !response.headers.has("connection")) {
      response.headers.set("connection", "close");
    }
    return response;
  };

  /**
   * In-process entry point that bypasses the public `404` shield for
   * routes declared with `internal: true`. Use it for cron jobs, admin
   * scripts, and integration tests that need to exercise privileged
   * handlers without exposing them to the network. All other security
   * middleware (CORS, CSRF, rate limit, etc.) still runs normally.
   *
   * @since 0.19.0
   */
  inject = async (request: Request): Promise<Response> => {
    return this.dispatch(request, { allowInternal: true });
  };

  private dispatch = async (
    request: Request,
    opts: { allowInternal?: boolean } = {},
  ): Promise<Response> => {
    if (this.draining) {
      return new Response(
        JSON.stringify({
          type: "https://daloyjs.dev/errors/shutting-down",
          title: "Service Unavailable",
          status: 503,
        }),
        {
          status: 503,
          headers: {
            "content-type": "application/problem+json",
            "retry-after": "5",
            // Tell HTTP/1.1 load balancers to close the keep-alive socket
            // immediately so the next request lands on a healthy instance
            // rather than coming back to a dying one.
            connection: "close",
          },
        },
      );
    }
    this.inflight++;
    let requestId = randomId();
    // Skip the per-request child-logger allocation when the app was
    // constructed with `{ logger: false }`. noopLogger.child() returns
    // itself, so the binding is wasted work on every request.
    const baseLog = this.log;
    let log =
      baseLog === noopLogger ? noopLogger : requestLogger(baseLog, requestId, request);
    const stripFingerprint = this.fingerprint;
    // One timer per request bounds hooks, body read and handler together. It
    // is created at the first asynchronous step, so a fully synchronous
    // request never arms a timer, and it is cleared in `finally`. Starts at
    // the app value and switches to the route's own once it is matched.
    let timeoutMs = this.options.requestTimeoutMs;
    let deadline: RequestDeadline | undefined;
    let ctx: BaseContext<any, any> | undefined;
    // Synthetic OPTIONS-preflight context, tracked only so the `finally` block
    // can run request finalizers registered on it (it is never `ctx`).
    let preflightCtx: BaseContext<any, any> | undefined;
    // Set once a global `onRequest` hook has seen this request. Such a hook
    // may correlate per-request state (span, timer, in-flight gauge) that
    // only `onSend` / `onResponse` release, so the error path must hand
    // those finalizers a context even when routing never built one.
    let onRequestRan = false;
    // Context handed to `onError` / `onSend` / `onResponse` on the error
    // path: `ctx`, or a bootstrap context when only `onRequest` ran.
    let hookCtx: BaseContext<any, any> | undefined;
    const globalHooks = this.globalHooks;
    let activeErrorHook = globalHooks.onError;
    let activeResponseHook = globalHooks.onResponse;
    let activeSendHook = globalHooks.onSend;

    try {
      // Singleton-duplicate + reserved-prefix + header-count cap share ONE
      // Headers.forEach walk (assertInboundHeaderGuards) instead of a
      // three-Headers.get() pass plus a separate walk.
      assertInboundHeaderGuards(
        request.headers,
        this.options.maxHeaderCount ?? DEFAULT_MAX_HEADER_COUNT,
      );
      if (this.hostMatcher !== undefined && !this.hostAllowed(request.url)) {
        throw new BadRequestError("Invalid Host header");
      }
      this.assertTrustProxyConfigured(request);
      this.assertBootGuards();
      // Bound every body read before any user hook can see the request
      // (global / route onRequest, preBody, raw handlers). Installed only
      // when something other than the capped schema parser could read the
      // body, and a no-op for GET/HEAD or within-limit pre-buffered bodies.
      let bodyCapped = false;
      if (globalHooks.onRequest !== undefined) {
        capRequestBody(request, this.options.bodyLimitBytes);
        bodyCapped = true;
        onRequestRan = true;
        const onRequestResult = globalHooks.onRequest(request);
        if (isPromiseLike(onRequestResult)) await onRequestResult;
      }

      const method = request.method as HttpMethod;
      const requestUrl = request.url;
      const pathname = getPathnameFast(requestUrl);
      let url: URL | undefined;
      const getUrl = (): URL => (url ??= new URL(requestUrl));
      const headFallback = method === "HEAD";
      const match =
        this.router.find(method, pathname) ??
        (headFallback ? this.router.find("GET", pathname) : undefined);

      // Hide internal routes from the public adapter surface. The router
      // still finds them so app.inject() can dispatch normally, but
      // app.fetch() responds 404 to avoid leaking existence.
      // A capture that decoded `%2F`/`%5C` is refused unless the route opted
      // in, and answered like a hidden route (404, no 405/Allow probing).
      const internalHidden =
        (match?.handler.def.internal === true && opts.allowInternal !== true) ||
        (match?.encodedSeparator === true &&
          match.handler.def.allowEncodedSlash !== true);

      if (match && !internalHidden) {
        this.assertCrossOriginAllowed(
          request,
          requestUrl,
          method,
          match.handler.fullCorsOriginAllows,
        );
      } else {
        this.assertCrossOriginAllowed(request, requestUrl, method, [
          ...this.globalCorsAllows,
          ...this.corsOriginAllows,
        ]);
      }

      if (!match || internalHidden) {
        if (internalHidden) {
          // Don't leak existence via 405/Allow header. Always 404.
          throw new NotFoundError(`No route for ${request.method} ${pathname}`);
        }
        const rawAllowed = this.router.allowedMethods(pathname);
        // Filter out methods whose route definitions are marked
        // `internal: true` unless the caller explicitly opted in via
        // app.inject(). This prevents 405/Allow from leaking the
        // existence of hidden admin/cron endpoints.
        const allowed = opts.allowInternal
          ? rawAllowed
          : rawAllowed.filter((m) => {
            const candidate = this.router.find(m, pathname);
            return candidate?.handler.def.internal !== true;
          });
        // On the throw paths (405 -> MethodNotAllowedError, 404 -> NotFoundError)
        // ctx is only read by a registered onError hook. Build it lazily so
        // the common no-hook 404 doesn't allocate a context object, spread
        // `decorations`, iterate headers, or materialize a `Headers`
        // instance just to be thrown away. The 204 OPTIONS preflight branch
        // below uses its own `synthCtx`, so this skip is safe for it too.
        const coldPreBody =
          method === "OPTIONS" ? undefined : this.coldPathHooks.preBody;
        const coldGuards =
          method === "OPTIONS" ? undefined : this.coldPathHooks.beforeHandle;
        const needsCtx =
          allowed.length > 0 && method === "OPTIONS"
            ? false // OPTIONS path builds synthCtx
            : activeErrorHook !== undefined ||
            coldPreBody !== undefined ||
            coldGuards !== undefined;
        if (needsCtx) {
          ctx = coldPathContext(
            request,
            requestUrl,
            this.decorations,
            requestId,
            log,
            true,
          );
        }
        if (coldPreBody !== undefined) {
          const guardResult = coldPreBody(ctx!);
          const guarded = isPromiseLike(guardResult)
            ? await guardResult
            : guardResult;
          if (guarded instanceof Response) {
            copyContextHeaders(ctx!, guarded);
            if (!guarded.headers.has("x-request-id")) {
              guarded.headers.set("x-request-id", requestId);
            }
            const fin = finalizeResponse(
              guarded,
              ctx!,
              this.coldPathHooks,
              stripFingerprint,
            );
            return isPromiseLike(fin) ? await fin : fin;
          }
        }
        if (coldGuards !== undefined) {
          const guardResult = coldGuards(ctx!);
          const guarded = isPromiseLike(guardResult)
            ? await guardResult
            : guardResult;
          if (guarded instanceof Response) {
            copyContextHeaders(ctx!, guarded);
            if (!guarded.headers.has("x-request-id")) {
              guarded.headers.set("x-request-id", requestId);
            }
            const fin = finalizeResponse(
              guarded,
              ctx!,
              this.coldPathHooks,
              stripFingerprint,
            );
            return isPromiseLike(fin) ? await fin : fin;
          }
        }
        if (allowed.length > 0) {
          if (method === "OPTIONS") {
            // Synthesize a preflight: let global hooks (e.g. CORS) intercept;
            // otherwise return 204 with Allow header.
            // Cast through `unknown` so the synthetic preflight context still
            // compiles when a consumer augments `AppState` (no user state here).
            const synthCtx = {
              request,
              params: {},
              query: {},
              headers: headersToObject(request.headers),
              body: undefined,
              state: { ...this.decorations, requestId, log },
              set: new LazyResponseSet(),
            } as unknown as BaseContext<any, any>;
            preflightCtx = synthCtx;
            const preflightHooks = this.coldPathHooks;
            const interceptedResult = preflightHooks.beforeHandle?.(synthCtx);
            const intercepted = isPromiseLike(interceptedResult)
              ? await interceptedResult
              : interceptedResult;
            if (intercepted instanceof Response) {
              copyContextHeaders(synthCtx, intercepted);
              // Same correlation id as the 204 fallback and the cold guard paths.
              if (!intercepted.headers.has("x-request-id")) {
                intercepted.headers.set("x-request-id", requestId);
              }
              const fin = finalizeResponse(
                intercepted,
                synthCtx,
                preflightHooks,
                stripFingerprint,
              );
              return isPromiseLike(fin) ? await fin : fin;
            }
            const res = new Response(null, {
              status: 204,
              headers: { allow: allowed.join(", ") },
            });
            copyContextHeaders(synthCtx, res);
            res.headers.set("x-request-id", requestId);
            const fin2 = finalizeResponse(
              res,
              synthCtx,
              preflightHooks,
              stripFingerprint,
            );
            return isPromiseLike(fin2) ? await fin2 : fin2;
          }
          throw new MethodNotAllowedError(allowed);
        }
        throw new NotFoundError(`No route for ${request.method} ${pathname}`);
      }

      const {
        def,
        hooks,
        mergedHooks: allHooks,
        hasFinalizeHook,
        bodyLimitBytes: routeBodyLimit,
      } = match.handler;
      timeoutMs = match.handler.requestTimeoutMs;
      activeErrorHook = allHooks.onError;
      activeResponseHook = allHooks.onResponse;
      activeSendHook = allHooks.onSend;

      if (bodyCapped) {
        // A global onRequest hook capped the body at the app limit before the
        // route was known; a route with its own limit replaces that cap.
        if (routeBodyLimit !== this.options.bodyLimitBytes) {
          capRequestBody(request, routeBodyLimit);
          (request as unknown as Record<symbol, unknown>)[DALOY_REQUEST_BODY_LIMIT] = routeBodyLimit;
        }
      } else {
        // A schema route with no onRequest / preBody hook reads its body only
        // through the capped parser (readBodyLimited), so it skips the wrap.
        if (
          def.request?.body === undefined ||
          hooks.onRequest !== undefined ||
          allHooks.preBody !== undefined
        ) {
          capRequestBody(request, routeBodyLimit);
        }
        if (routeBodyLimit !== this.options.bodyLimitBytes) {
          (request as unknown as Record<symbol, unknown>)[DALOY_REQUEST_BODY_LIMIT] = routeBodyLimit;
        }
      }
      if (hooks.onRequest !== undefined) {
        const routeOnRequestResult = hooks.onRequest(request);
        if (isPromiseLike(routeOnRequestResult)) await routeOnRequestResult;
      }

      // Build a minimal route context before validation or body I/O so cheap
      // perimeter hooks can reject unauthenticated callers without consuming
      // an attacker-controlled request stream. The body cap is already in
      // place (see above), before any hook could read the request.
      ctx = createPreBodyContext(request, getUrl, match.params);
      // Apply the route's CORS policy before any preBody hook can end the
      // request, so an auth 401/403 or a 413/415/422 body error is readable
      // by the browser instead of surfacing as a generic "CORS error". Every
      // exit path copies ctx.set.headers onto the response. Disallowed
      // origins still get no Access-Control-Allow-Origin (only Vary: Origin).
      const corsDecorate = match.handler.corsDecorate;
      if (corsDecorate !== undefined) corsDecorate(request, ctx.set.headers);
      // Matched route template for low-cardinality labels (`http.route`).
      ctx.routePath = def.path as string;
      // Stable two-field write keeps `ctx.state`'s hidden class consistent across
      // requests for the common no-decorator case. The decorations spread only
      // fires when `app.decorate()` was actually called.
      const state = ctx.state as Record<string, unknown>;
      state.requestId = requestId;
      state.log = log;
      // Apply the decorations captured for THIS route's scope (see
      // `CompiledRoute.decorations`) rather than the root app's bag, so a
      // plugin's decorations reach only that plugin's routes. `undefined` when
      // the scope had none keeps the common case allocation-free.
      const routeDecorations = match.handler.decorations;
      if (routeDecorations !== undefined)
        Object.assign(state, routeDecorations);

      if (allHooks.preBody !== undefined) {
        const preBodyResult = allHooks.preBody(ctx);
        const preBody = isPromiseLike(preBodyResult)
          ? await (timeoutMs === 0
            ? preBodyResult
            : (deadline ??= new RequestDeadline(timeoutMs, request, this.options.requestTimeoutStatus ?? 408)).race(preBodyResult))
          : preBodyResult;
        const overriddenId = state.requestId;
        if (
          typeof overriddenId === "string" &&
          overriddenId.length > 0 &&
          overriddenId !== requestId
        ) {
          requestId = overriddenId;
          // Rebind the request logger so its lines carry the same id as the
          // x-request-id header. Only when the id really changed.
          if (log !== noopLogger) {
            log = requestLogger(baseLog, requestId, request);
            state.log = log;
          }
        }
        if (preBody !== undefined && !(preBody instanceof Response)) refuseHookResult("preBody", preBody);
        if (preBody instanceof Response) {
          if (
            preBody.status < 400 &&
            match.handler.requiresAuthRun &&
            (state as Record<PropertyKey, unknown>)[AUTH_RAN] !== true
          ) {
            this.refuseUnauthenticatedRoute(def, state as Record<PropertyKey, unknown>);
          }
          assertAcknowledgedSuccessfulHookResponse(preBody, def, "preBody");
          copyContextHeaders(ctx, preBody);
          if (!preBody.headers.has("x-request-id"))
            preBody.headers.set("x-request-id", requestId);
          if (hasFinalizeHook) {
            const fin = finalizeResponse(
              preBody,
              ctx,
              allHooks,
              stripFingerprint,
            );
            return isPromiseLike(fin) ? await fin : fin;
          }
          return finalizeFast(preBody, stripFingerprint);
        }
        // If a deferred preBody hook (such as `requestDecompression()`) inflated
        // the body onto `DALOY_REQUEST_RAW_BODY`, re-check the route's body limit
        // on routes without a body schema so raw-body handlers cannot read an
        // inflated payload that exceeds it.
        if (def.request?.body === undefined) {
          capRequestBody(request, routeBodyLimit);
        }
      }

      // Validation remains sync-first; only an async schema or an actual body
      // stream read suspends. `beforeHandle` still receives the fully validated
      // context for compatibility with body-aware middleware.
      const failureBudgets = (allHooks as Record<PropertyKey, unknown>)[
        VALIDATION_FAILURE_BUDGETS
      ] as readonly ValidationBudgetHook[] | undefined;
      const validatedCtx =
        failureBudgets === undefined
          ? validateContext(ctx as RequestContext, def, this.options, routeBodyLimit)
          : validateChargingBudgets(
              ctx as RequestContext,
              def,
              this.options,
              routeBodyLimit,
              failureBudgets,
            );
      ctx = isPromiseLike(validatedCtx)
        ? await (timeoutMs === 0
          ? validatedCtx
          : (deadline ??= new RequestDeadline(timeoutMs, request, this.options.requestTimeoutStatus ?? 408)).race(validatedCtx))
        : validatedCtx;

      if (allHooks.beforeHandle !== undefined) {
        const beforeResult = allHooks.beforeHandle(ctx);
        const before = isPromiseLike(beforeResult)
          ? await (timeoutMs === 0
            ? beforeResult
            : (deadline ??= new RequestDeadline(timeoutMs, request, this.options.requestTimeoutStatus ?? 408)).race(beforeResult))
          : beforeResult;
        // Honor any request id override applied by middleware (e.g. the
        // `requestId()` Hooks bundle replaces the framework-generated value
        // with a trusted incoming header or a user-supplied generator).
        const overriddenId = state.requestId;
        if (
          typeof overriddenId === "string" &&
          overriddenId.length > 0 &&
          overriddenId !== requestId
        ) {
          requestId = overriddenId;
          // Rebind the request logger so its lines carry the same id as the
          // x-request-id header. Only when the id really changed.
          if (log !== noopLogger) {
            log = requestLogger(baseLog, requestId, request);
            state.log = log;
          }
        }
        if (before !== undefined && !(before instanceof Response)) refuseHookResult("beforeHandle", before);
        if (before instanceof Response) {
          // A cache hit or an idempotent replay answers here; it must not
          // serve a protected route's stored response to an unauthenticated
          // request any more than the handler may.
          if (
            before.status < 400 &&
            match.handler.requiresAuthRun &&
            (state as Record<PropertyKey, unknown>)[AUTH_RAN] !== true
          ) {
            this.refuseUnauthenticatedRoute(def, state as Record<PropertyKey, unknown>);
          }
          assertAcknowledgedSuccessfulHookResponse(before, def, "beforeHandle");
          copyContextHeaders(ctx, before);
          if (!before.headers.has("x-request-id"))
            before.headers.set("x-request-id", requestId);
          if (hasFinalizeHook) {
            const fin = finalizeResponse(
              before,
              ctx,
              allHooks,
              stripFingerprint,
            );
            return isPromiseLike(fin) ? await fin : fin;
          }
          return finalizeFast(before, stripFingerprint);
        }
      }

      if (
        match.handler.requiresAuthRun &&
        (ctx.state as Record<PropertyKey, unknown>)[AUTH_RAN] !== true
      ) {
        this.refuseUnauthenticatedRoute(def, state as Record<PropertyKey, unknown>);
      }
      const runResult = this.options.mockMode
        ? mockResponseFor(def)
        : def.handler(ctx);
      let result: any = isPromiseLike(runResult)
        ? await (timeoutMs === 0
          ? runResult
          : (deadline ??= new RequestDeadline(timeoutMs, request, this.options.requestTimeoutStatus ?? 408)).race(runResult))
        : runResult;

      if (allHooks.afterHandle !== undefined) {
        const afterResult = allHooks.afterHandle(ctx, result);
        const afterReturn = isPromiseLike(afterResult)
          ? await (timeoutMs === 0
            ? afterResult
            : (deadline ??= new RequestDeadline(timeoutMs, request, this.options.requestTimeoutStatus ?? 408)).race(afterResult))
          : afterResult;
        if (afterReturn !== undefined) result = afterReturn;
      }

      // Explicit escape hatch: a handler (or an `afterHandle` transform) may
      // return a raw web-standard `Response` only when the route acknowledges
      // that its body is opaque and will not be schema-validated. Without the
      // acknowledgement, fail closed instead of silently bypassing response
      // field stripping. Acknowledged responses still use the normal finalizer
      // so headers, request ids, hooks, fingerprint stripping, and HEAD
      // semantics remain intact.
      if (result instanceof Response) {
        if (def.acknowledgeNoResponseBodySchema !== true) {
          throw new InternalError(
            "Raw Response refused: set acknowledgeNoResponseBodySchema: true on the route " +
            "to explicitly accept that its response body bypasses schema validation.",
          );
        }
        copyContextHeaders(ctx, result);
        if (!result.headers.has("x-request-id")) {
          result.headers.set("x-request-id", requestId);
        }
        let finalizedRaw: Response;
        if (hasFinalizeHook) {
          const fin = finalizeResponse(result, ctx, allHooks, stripFingerprint);
          finalizedRaw = isPromiseLike(fin) ? await fin : fin;
        } else {
          finalizedRaw = finalizeFast(result, stripFingerprint);
        }
        if (method === "HEAD") {
          return new Response(null, {
            status: finalizedRaw.status,
            statusText: finalizedRaw.statusText,
            headers: finalizedRaw.headers,
          });
        }
        return finalizedRaw;
      }

      const serializeResultRes = serializeResult(
        result,
        def,
        this.options.validateResponses ?? true,
        // Adapter shims set this marker on their request prototype to declare
        // that the response consumer only reads status/headers/raw-body — see
        // DALOY_LIGHT_RESPONSE_OK. Everyone else gets a real Response.
        (request as unknown as Record<symbol, unknown>)[
        DALOY_LIGHT_RESPONSE_OK
        ] === true,
      );
      let response: Response = isPromiseLike(serializeResultRes)
        ? await serializeResultRes
        : serializeResultRes;
      copyContextHeaders(ctx, response);
      // `serializeResult` always builds a fresh Response with no request id —
      // skip the `has()` probe and set directly. Saves one undici contains()
      // call per request on the hot path.
      response.headers.set("x-request-id", requestId);
      let finalized: Response;
      if (hasFinalizeHook) {
        const fin = finalizeResponse(response, ctx, allHooks, stripFingerprint);
        finalized = isPromiseLike(fin) ? await fin : fin;
      } else {
        finalized = finalizeFast(response, stripFingerprint);
      }
      if (method === "HEAD") {
        return new Response(null, {
          status: finalized.status,
          statusText: finalized.statusText,
          headers: finalized.headers,
        });
      }
      return finalized;
    } catch (err) {
      // A request rejected before routing built a context (cross-origin
      // guard, a 404/405 without an `onError` hook) still went through a
      // global `onRequest`. Give the error and finalizer hooks a bootstrap
      // context so they can correlate and release per-request state;
      // without one an `otelTracing()` span is never ended and an
      // `httpMetrics()` in-flight gauge never comes back down. `ctx` itself
      // stays undefined so the CORS/header decision below is unchanged.
      if (ctx === undefined && onRequestRan) {
        hookCtx = coldPathContext(
          request,
          request.url,
          this.decorations,
          requestId,
          log,
          false,
        );
      } else {
        hookCtx = ctx;
      }
      // Skip the unconditional `await activeErrorHook?.(...)`: when no
      // error hook is registered (the common case), `await undefined`
      // still schedules a microtask. Branching first lets the hot error
      // path stay synchronous.
      let handled: unknown;
      if (activeErrorHook !== undefined) {
        const r = activeErrorHook(err, hookCtx);
        handled = isPromiseLike(r) ? await r : r;
      }
      if (handled instanceof Response) {
        if (ctx) copyContextHeaders(ctx, handled);
        else this.applyAppCorsPolicy(request, handled);
        if (!handled.headers.has("x-request-id"))
          handled.headers.set("x-request-id", requestId);
        return finalizeResponse(
          handled,
          hookCtx,
          {
            onSend: activeSendHook,
            onResponse: activeResponseHook,
          },
          stripFingerprint,
        );
      }
      // When the client has already disconnected, classify
      // the request at `disconnectStatusCode` (default 499) instead of
      // letting an AbortError bubble up as a generic 5xx. Logged at `info`
      // so disconnect storms do not look like service incidents.
      // `err instanceof HttpError` first: the framework's own thrown
      // problem errors short-circuit before any signal/option lookup.
      const isHttp = err instanceof HttpError;
      const disconnectCode = isHttp
        ? 0
        : (this.options.disconnectStatusCode ?? 499);
      if (disconnectCode > 0 && request.signal?.aborted === true) {
        if (isCausedByAbort(err, request.signal.reason)) {
          log.info(
            { event: "request.disconnected", status: disconnectCode },
            "Client disconnected before response was sent",
          );
        } else {
          // The client is gone, but the handler failed for some other reason.
          // Keep the error and its stack at `error` level so a client cannot
          // hide a real fault from logs and alerts by hanging up first.
          log.error(
            {
              event: "request.disconnected",
              status: disconnectCode,
              err: serializeErr(err),
            },
            "Client disconnected and the handler failed with an error not caused by the abort",
          );
        }
        // Marked so first-party idempotency releases the key instead of
        // storing this empty response for the client's retry.
        const res = markDisconnectResponse(new Response(null, {
          status: disconnectCode,
          headers: {
            "content-type": "application/problem+json",
            "x-request-id": requestId,
          },
        }));
        if (ctx) copyContextHeaders(ctx, res);
        else this.applyAppCorsPolicy(request, res);
        return finalizeResponse(
          res,
          hookCtx,
          {
            onSend: activeSendHook,
            onResponse: activeResponseHook,
          },
          stripFingerprint,
        );
      }
      const httpErr: HttpError = isHttp
        ? (err as HttpError)
        : new InternalError(
          err instanceof Error ? err.message : "Unexpected error",
        );
      if (httpErr.status >= 500)
        log.error({ err: serializeErr(err) }, httpErr.problem.title);
      if (httpErr.status < 500)
        log.warn({ status: httpErr.status }, httpErr.problem.title);
      const res = httpErr.toResponse({
        production: this.redactsErrorDetail(),
        requestId,
      });
      if (ctx) copyContextHeaders(ctx, res);
      else this.applyAppCorsPolicy(request, res);
      if (!res.headers.has("x-request-id"))
        res.headers.set("x-request-id", requestId);
      return finalizeResponse(
        res,
        hookCtx,
        {
          onSend: activeSendHook,
          onResponse: activeResponseHook,
        },
        stripFingerprint,
      );
    } finally {
      if (deadline !== undefined) deadline.clear();
      if (deadline === undefined || !deadline.abandonedStepPending) {
        this.inflight--;
        // Guaranteed lease release (e.g. concurrencyLimit slots) that does not
        // depend on every onSend/onError hook succeeding. One boolean read when
        // no middleware ever registered a finalizer.
        if (requestFinalizersEnabled) {
          runRequestFinalizers(ctx);
          runRequestFinalizers(preflightCtx);
          if (hookCtx !== ctx) runRequestFinalizers(hookCtx);
        }
      } else {
        // The deadline answered while a hook or the handler was still running.
        // Hold the leases (concurrencyLimit slot, idempotency reservation) and
        // the shutdown-drain count until that work settles, so maxConcurrent
        // bounds running work and graceful shutdown waits for it. Bounded by
        // RequestDeadline's grace window so a step that never settles cannot
        // pin a slot forever.
        deadline.afterAbandonedStep(() => {
          this.inflight--;
          if (requestFinalizersEnabled) {
            runRequestFinalizers(ctx);
            runRequestFinalizers(preflightCtx);
            if (hookCtx !== ctx) runRequestFinalizers(hookCtx);
          }
        });
      }
    }
  };

  /**
   * In-process test client. Accepts the same arguments as the global `fetch`
   * but routes them through `this.fetch` without a network hop. Relative URLs
   * (starting with `/`) are resolved against `http://test.local`.
   *
   * @example
   * ```ts
   * const res = await app.request("/books/123");
   * assert.equal(res.status, 200);
   * const json = await res.json();
   * ```
   *
   * @param input - URL, path, or `Request` to dispatch.
   * @param init - Standard `RequestInit` (ignored if `input` is a `Request`).
   * @returns Fulfills with the `Response` produced by the matching handler.
   */
  request(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const url =
      typeof input === "string" && input.startsWith("/")
        ? `http://test.local${input}`
        : input;
    const req = url instanceof Request ? url : new Request(url as any, init);
    return this.fetch(req);
  }

  /**
   * Emit a one-time development warning when any route declares a `2xx`
   * response without a body schema, because response-field stripping
   * (OWASP API3) does not run for those responses — a handler returning
   * undeclared fields would leak them. Silent in production (operators run
   * `daloy doctor` in CI for the same finding) and when
   * `secureDefaults: false`. See {@link findRoutesMissingResponseBodySchema}.
   */
  private warnMissingResponseBodySchemas(): void {
    // Production too: that is where an undeclared field actually leaks.
    if (this.options.secureDefaults === false) return;
    const offending = findRoutesMissingResponseBodySchema(this.routes);
    if (offending.length === 0) return;
    this.log.warn(
      {
        event: "security.response.bodySchemaMissing",
        count: offending.length,
        routes: offending.slice(0, 20),
      },
      `${offending.length} route(s) declare a 2xx response with no body schema; ` +
      "response field-level stripping (OWASP API3) is not applied there, so a handler that " +
      "returns undeclared fields will leak them. Declare a response body schema, or set " +
      "`acknowledgeNoResponseBodySchema: true` on routes that intentionally return an opaque " +
      "or body-less response. Run `daloy doctor` to list them. " +
      "See https://daloyjs.dev/docs/security/owasp-api-top-10#api3",
    );
  }

  /**
   * Return a JSON-serializable summary of every registered route. Useful for
   * dead-route detection, dashboards, and tests that want to assert against
   * the route table without parsing the OpenAPI document.
   *
   * @returns Array of one {@link IntrospectedRoute} per registered route.
   */
  introspect(): IntrospectedRoute[] {
    return this.routes.map((r) => {
      const route: IntrospectedRoute = {
        method: r.method,
        path: r.path,
        hasBody: hasRequestSchema(r.request, "body"),
        hasQuery: hasRequestSchema(r.request, "query"),
        hasParams: hasRequestSchema(r.request, "params"),
        hasHeaders: hasRequestSchema(r.request, "headers"),
        responses: Object.keys(r.responses).map(Number),
      };
      if (r.operationId !== undefined) route.operationId = r.operationId;
      if (r.tags !== undefined) route.tags = r.tags;
      if (r.summary !== undefined) route.summary = r.summary;
      if (r.description !== undefined) route.description = r.description;
      if (r.deprecated !== undefined) route.deprecated = r.deprecated;
      if (r.auth !== undefined) route.auth = r.auth;
      if (r.meta !== undefined) route.meta = r.meta;
      return route;
    });
  }

  /**
   * Begin graceful shutdown.
   *
   * Subsequent calls to {@link App.fetch} immediately reply `503 Service
   * Unavailable` with `Retry-After: 5`. Listeners registered with
   * {@link App.onShutdown} fire first (so observability plugins can publish a
   * "draining" signal); then the app waits up to `timeoutMs` for in-flight
   * requests to settle; finally, {@link App.onClose} cleanups run.
   *
   * The Node, Bun, and Deno adapters call this automatically on `SIGINT` /
   * `SIGTERM`. Call it manually from custom runtimes or integration tests.
   *
   * @param timeoutMs - Maximum time (ms) to wait for inflight requests. Default: `10_000`.
   * @param reason - Optional human-readable reason forwarded to listeners.
   * @returns Resolves once draining + cleanups complete (or the timeout elapses).
   */
  async shutdown(timeoutMs = 10_000, reason?: string): Promise<void> {
    this.draining = true;
    if (!this.shutdownListenersRun) {
      this.shutdownListenersRun = true;
      const event: ShutdownEvent = { reason, timeoutMs };
      for (const listener of this.shutdownListeners) {
        try {
          await listener(event);
        } catch (err) {
          this.log.error({ err }, "onShutdown listener failed");
        }
      }
    }
    // Kill idle keep-alive connections immediately so they cannot
    // be re-used for a new request that would race with the drain. Adapters
    // (Node) register a hook here. In-flight requests are unaffected.
    for (const hook of this.idleConnectionCloseHooks) {
      try {
        hook();
      } catch (err) {
        this.log.error({ err }, "idleConnectionCloseHook failed");
      }
    }
    const start = Date.now();
    while (this.inflight > 0 && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!this.closeHooksRun) {
      this.closeHooksRun = true;
      for (const hook of this.closeHooks) {
        await hook();
      }
    }
    this.log.info({ inflight: this.inflight }, "DaloyJS shutdown complete");
  }

  /**
   * Alias for {@link App.shutdown}. Matches the Node `Server.close()` shape
   * and reads more naturally from adapters that want a single "stop"
   * method.
   *
   * @since 0.18.0
   */
  async close(timeoutMs = 10_000, reason?: string): Promise<void> {
    return this.shutdown(timeoutMs, reason);
  }

  /**
   * Adapter-private hook to register a callback that runs synchronously
   * when {@link App.shutdown} begins draining. The Node adapter uses this
   * to invoke `server.closeIdleConnections()` so keep-alive sockets without
   * an in-flight request are killed immediately instead of being held open
   * until the OS / load balancer notices.
   *
   * Not part of the documented public API surface: subject to change.
   *
   * @internal
   */
  _registerIdleConnectionCloseHook(hook: () => void): void {
    this.idleConnectionCloseHooks.push(hook);
  }
}

// ---------- helpers ----------

/** Derive a stable camel-case operation id from an HTTP method and route path. */
function inferOperationId(method: HttpMethod, path: PathString): string {
  if (path === "/") return `${method.toLowerCase()}Root`;
  const capitalizeWords = (value: string): string =>
    value
      .split(/[-_]/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join("");
  const suffix = path
    .slice(1)
    .split("/")
    .map((segment) =>
      segment.startsWith(":")
        ? `By${capitalizeWords(segment.slice(1))}`
        : capitalizeWords(segment),
    )
    .join("");
  return `${method.toLowerCase()}${suffix}`;
}

function joinPath(a: string, b: string): string {
  const left = a.replace(/\/+$/, "");
  const right = b.startsWith("/") ? b : `/${b}`;
  const joined = `${left}${right}`;
  return joined === "" ? "/" : joined;
}

/** Entry of a built-in probe route's fixed-window counter. */
type ProbeBucket = { count: number; resetMs: number };

/**
 * Upper bound on distinct identities a built-in probe route (`/metrics`,
 * health/readiness, the CSP report receiver) keeps counters for. Beyond it,
 * expired entries are swept and then the oldest live ones are evicted, so a
 * flood of fresh client addresses (an IPv6 sweep, or forwarded identities
 * from a trusted proxy) cannot grow the map without bound.
 */
const PROBE_BUCKET_MAX_ENTRIES = 10_000;

/**
 * Count one hit on a probe route's fixed-window limiter.
 *
 * @returns `0` when the request is within the limit, otherwise the number of
 *   seconds until the window resets (for `Retry-After`).
 */
function probeRateLimitHit(
  buckets: Map<string, ProbeBucket>,
  key: string,
  now: number,
  config: { windowMs: number; limit: number }
): number {
  const entry = buckets.get(key);
  if (entry !== undefined && entry.resetMs > now) {
    entry.count++;
    return entry.count > config.limit ? Math.ceil((entry.resetMs - now) / 1000) : 0;
  }
  if (entry !== undefined) buckets.delete(key);
  if (buckets.size >= PROBE_BUCKET_MAX_ENTRIES) {
    // Every entry is (re)inserted with `now + windowMs`, so Map insertion
    // order is expiry order: expired entries form a prefix. Sweep that prefix,
    // then evict the oldest live entries until there is room — O(evicted),
    // not O(size), per new identity.
    for (const [k, v] of buckets) {
      if (v.resetMs > now) break;
      buckets.delete(k);
    }
    while (buckets.size >= PROBE_BUCKET_MAX_ENTRIES) {
      buckets.delete(buckets.keys().next().value as string);
    }
  }
  buckets.set(key, { count: 1, resetMs: now + config.windowMs });
  return 0;
}

/**
 * Client address for a built-in observability route (`/healthz`, `/readyz`,
 * `/metrics`, CSP report), resolved through {@link resolveClientIp} under the
 * app's declared `behindProxy` posture: the TCP peer for an unset or `"none"`
 * posture, and a forwarded identity only from a verified proxy peer. Raw
 * `X-Real-IP` / `Fly-Client-IP` headers are never read directly, so a caller
 * cannot rotate them to mint fresh buckets or forge an attribution.
 *
 * @param request - Inbound request.
 * @param behindProxy - The app's validated `behindProxy` posture.
 * @returns A `parseIp`-valid address, or `undefined` when the adapter exposed
 *   no peer (or the resolved value is not an IP).
 */
function probeClientIp(
  request: Request,
  behindProxy: BehindProxyConfig | undefined,
): string | undefined {
  const ip = resolveClientIp(request, behindProxy);
  return ip !== undefined && parseIp(ip) !== undefined ? ip : undefined;
}

/**
 * Rate-limit key for a built-in observability route: the
 * {@link probeClientIp} address normalized like `rateLimit()` does (IPv4
 * canonicalized, IPv6 grouped per `/64`), so one client cannot exhaust
 * another peer's budget. Falls back to one shared `"global"` bucket only when
 * no client address is available (edge runtimes without peer metadata).
 *
 * @param request - Inbound request.
 * @param behindProxy - The app's validated `behindProxy` posture.
 * @returns A stable string key for the bounded in-memory rate-limit map.
 */
function healthRouteKey(
  request: Request,
  behindProxy: BehindProxyConfig | undefined,
): string {
  const ip = probeClientIp(request, behindProxy);
  return ip === undefined ? "global" : `ip:${ipRateLimitIdentity(ip, 64)}`;
}

/** Signature of the decorator `cors()` exposes under {@link CORS_RESPONSE_DECORATOR}. */
type CorsDecorator = (request: Request, headers: Headers) => void;

/**
 * The last `cors()` response decorator across a route's hook layers, in the
 * order their `beforeHandle` hooks run (so the policy matches the one that
 * would end up on the response).
 */
function corsDecoratorFromHooks(layers: Hooks[]): CorsDecorator | undefined {
  let found: CorsDecorator | undefined;
  for (const hooks of layers) {
    const decorate = (hooks as Record<PropertyKey, unknown>)[CORS_RESPONSE_DECORATOR];
    if (typeof decorate === "function") found = decorate as CorsDecorator;
  }
  return found;
}

function corsOriginAllowsFromHooks(layers: Hooks[]): CorsOriginAllow[] {
  const allows: CorsOriginAllow[] = [];
  for (const hooks of layers) {
    const record = hooks as Record<PropertyKey, unknown>;
    const allow = record[CORS_ORIGIN_ALLOW_MARKER];
    if (typeof allow === "function") {
      allows.push(allow as CorsOriginAllow);
    } else if (record[CORS_HOOK_MARKER] === true) {
      // Third-party CORS helpers can still opt out of the guard with the
      // original marker. The first-party cors() stamps a stricter predicate
      // above, so disallowed origins are rejected before the handler runs.
      allows.push(() => true);
    }
  }
  return allows;
}

/**
 * Detect header-mutating middleware on a WebSocket route's
 * effective hook stack. Returns a list of human-readable names for any
 * middleware that would otherwise lose its headers to the post-upgrade
 * RFC 6455 frame stream.
 * @internal
 */
function detectHeaderMutatingMiddleware(layers: Hooks[]): string[] {
  const found: string[] = [];
  for (const hooks of layers) {
    const record = hooks as Record<PropertyKey, unknown>;
    // Skip the framework-default auto-secureHeaders bundle — it is
    // installed by every App and only sets headers that are missing, so it
    // never conflicts with a WebSocket upgrade in practice.
    const isAuto = record[AUTO_SECURE_HEADERS_MARKER] === true;
    if (!isAuto && record[SECURE_HEADERS_MARKER] === true)
      found.push("secureHeaders()");
    if (record[CORS_HOOK_MARKER] === true) found.push("cors()");
    if (record[CSRF_HOOK_MARKER] === true) found.push("csrf()");
    if (record[COMPRESSION_HOOK_MARKER] === true) found.push("compression()");
  }
  return Array.from(new Set(found));
}

/**
 * Topological sort of plugin extensions. Refuses-at-call
 * on cyclic ordering with a structured error naming the cycle.
 *
 * @param exts - Extensions to order by their `before` / `after` constraints (Kahn's algorithm).
 * @returns The extensions in a valid execution order.
 * @throws Error on duplicate extension names, on a `before`/`after` cycle
 * (naming the members), or when two extensions mutate the same response
 * header without declaring an ordering between each other.
 * @internal
 */
export function topoSortExtensions(
  exts: ReadonlyArray<PluginExtension>,
): PluginExtension[] {
  const byName = new Map<string, PluginExtension>();
  for (const e of exts) {
    if (byName.has(e.name)) {
      throw new Error(
        `Duplicate plugin extension name: ${JSON.stringify(e.name)}.`,
      );
    }
    byName.set(e.name, e);
  }
  // Build adjacency: edge from A -> B means A must run before B.
  const edges = new Map<string, Set<string>>();
  for (const e of exts) edges.set(e.name, new Set());
  for (const e of exts) {
    for (const b of e.before ?? []) {
      if (byName.has(b)) edges.get(e.name)!.add(b);
    }
    for (const a of e.after ?? []) {
      if (byName.has(a)) edges.get(a)!.add(e.name);
    }
  }
  // Kahn's algorithm.
  const indeg = new Map<string, number>();
  for (const name of edges.keys()) indeg.set(name, 0);
  for (const [, outs] of edges) {
    for (const v of outs) indeg.set(v, (indeg.get(v) ?? 0) + 1);
  }
  const queue: string[] = [];
  for (const [name, d] of indeg) if (d === 0) queue.push(name);
  const out: PluginExtension[] = [];
  while (queue.length > 0) {
    const name = queue.shift()!;
    out.push(byName.get(name)!);
    for (const v of edges.get(name)!) {
      const d = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, d);
      if (d === 0) queue.push(v);
    }
  }
  if (out.length !== exts.length) {
    const remaining = Array.from(byName.keys()).filter(
      (n) => !out.some((e) => e.name === n),
    );
    throw new Error(
      `Plugin extension cycle detected among: ${remaining.map((n) => JSON.stringify(n)).join(", ")}.`,
    );
  }
  // Refuse pairs of extensions that mutate the same response
  // header without declaring a before/after ordering relative to each
  // other. The resulting header value would otherwise depend on plugin
  // registration order.
  for (let i = 0; i < exts.length; i++) {
    const a = exts[i]!;
    const aHeaders = a.responseHeaders;
    if (!aHeaders || aHeaders.length === 0) continue;
    const aSet = new Set(aHeaders.map((h) => h.toLowerCase()));
    for (let j = i + 1; j < exts.length; j++) {
      const b = exts[j]!;
      const bHeaders = b.responseHeaders;
      if (!bHeaders || bHeaders.length === 0) continue;
      const overlap = bHeaders
        .map((h) => h.toLowerCase())
        .filter((h) => aSet.has(h));
      if (overlap.length === 0) continue;
      const declared =
        (a.before ?? []).includes(b.name) ||
        (a.after ?? []).includes(b.name) ||
        (b.before ?? []).includes(a.name) ||
        (b.after ?? []).includes(a.name);
      if (!declared) {
        throw new Error(
          `Plugin extension header conflict: ${JSON.stringify(a.name)} and ` +
          `${JSON.stringify(b.name)} both mutate response header(s) ` +
          `${overlap.map((h) => JSON.stringify(h)).join(", ")} but neither ` +
          "declares a `before` or `after` relationship to the other. Add the " +
          "missing ordering to make the merged header value deterministic.",
        );
      }
    }
  }
  return out;
}

function securityMarkersFromHooks(
  layers: Hooks[],
): Pick<
  RouteSecurityMarkers,
  | "hasSession"
  | "hasCsrf"
  | "hasAuth"
  | "cacheBeforeTenancy"
  | "replayBeforeBudget"
> {
  let hasSession = false;
  let hasCsrf = false;
  let hasAuth = false;
  const flattened: Hooks[] = [];
  const expand = (hooks: Hooks): void => {
    const record = hooks as Record<PropertyKey, unknown>;
    if (record[SESSION_HOOK_MARKER] === true) hasSession = true;
    if (record[CSRF_HOOK_MARKER] === true) hasCsrf = true;
    if (record[AUTH_HOOK_MARKER] === true) hasAuth = true;
    const combined = record[COMBINED_BEFORE_HANDLE_LAYERS] as
      | CombinedBeforeHandleLayers
      | undefined;
    if (combined !== undefined && combined !== null && Array.isArray(combined.layers)) {
      for (const inner of combined.layers) expand(inner);
      return;
    }
    flattened.push(hooks);
  };
  for (const hooks of layers) expand(hooks);

  const scan = (ordered: readonly Hooks[]): void => {
    let cacheIndex = -1;
    let tenancyIndex = -1;
    let replayIndex = -1;
    let replayName = "";
    let budgetIndex = -1;
    for (let i = 0; i < ordered.length; i++) {
      const record = ordered[i] as Record<PropertyKey, unknown>;
      if (
        cacheIndex === -1 &&
        (record[RESPONSE_CACHE_HOOK_MARKER] === true ||
          record[IDEMPOTENCY_HOOK_MARKER] === true)
      )
        cacheIndex = i;
      if (record[TENANCY_HOOK_MARKER] === true)
        tenancyIndex = i;
      if (replayIndex === -1) {
        if (record[RESPONSE_CACHE_HOOK_MARKER] === true) {
          replayIndex = i;
          replayName = "responseCache()";
        } else if (record[IDEMPOTENCY_HOOK_MARKER] === true) {
          replayIndex = i;
          replayName = "idempotency()";
        }
      }
      if (
        Array.isArray(record[EARLY_REJECTION_MARKER]) &&
        (record[EARLY_REJECTION_MARKER] as unknown[]).length > 0
      )
        budgetIndex = i;
    }
    if (cacheIndex !== -1 && tenancyIndex !== -1 && cacheIndex < tenancyIndex) {
      cacheBeforeTenancy = true;
    }
    if (replayIndex !== -1 && budgetIndex !== -1 && replayIndex < budgetIndex) {
      replayBeforeBudget ??= replayName;
    }
  };
  let cacheBeforeTenancy = false;
  let replayBeforeBudget: string | null = null;
  // Registration order, with every() expanded: catches a replay written ahead
  // of a tenancy / rate-limit / throttle layer, including inside every().
  scan(flattened);
  // Execution order: the replay reordering can move an opaque auth-and-replay
  // bundle (except(every(auth, idempotency()))) ahead of an earlier opaque
  // bundle that holds the rate limit or the tenancy resolver. Judge what
  // actually runs first as well, expanding each bundle only to read markers.
  const executed: Hooks[] = [];
  const expandForMarkers = (hooks: Hooks): void => {
    const combined = (hooks as Record<PropertyKey, unknown>)[COMBINED_BEFORE_HANDLE_LAYERS] as
      | CombinedBeforeHandleLayers
      | undefined;
    if (combined !== undefined && combined !== null && Array.isArray(combined.layers)) {
      for (const inner of combined.layers) expandForMarkers(inner);
      return;
    }
    executed.push(hooks);
  };
  for (const bundle of _replayOrderedBundles(layers)) expandForMarkers(bundle);
  scan(executed);
  return { hasSession, hasCsrf, hasAuth, cacheBeforeTenancy, replayBeforeBudget };
}

function isStateChangingMethod(method: HttpMethod): boolean {
  return (
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE"
  );
}

/**
 * Fix guidance appended to the unconfigured-proxy refusal. It names the right
 * `behindProxy` value per deployment first, because whatever the message
 * suggests is what a developer (or a coding agent) will paste. `"none"` and
 * `trustProxy` cannot tell clients apart on an edge platform, where there is
 * no TCP peer, so `rateLimit()` would fall back to one shared bucket.
 */
const PROXY_FIX_HINT =
  `Declare where requests come from: app({ behindProxy: { hops: 1 } }) on Vercel, Cloudflare ` +
  `Workers, Netlify, Fly.io, Render, Railway, Heroku, or behind one nginx / load balancer ` +
  `(add 1 per extra proxy, e.g. Cloudflare in front of Vercel is { hops: 2 }); ` +
  `app({ behindProxy: { cidrs: [...] } }) to trust only your proxies' addresses; ` +
  `app({ behindProxy: "none" }) only when clients connect directly and no proxy sets these headers. ` +
  `Do not disable this guard to make the error go away: without a correct behindProxy, rateLimit() ` +
  `cannot tell clients apart. See https://daloyjs.dev/docs/security/boot-guards.`;

/**
 * Extract the pathname from a fully-qualified request URL without
 * constructing a `URL` object. ~10x cheaper than `new URL(...).pathname`
 * and used on the dispatch hot path; full `URL` parsing is deferred until
 * something actually reads `searchParams`. Mirrors Hono's `getPath`
 * approach.
 *
 * Handles the standard `http(s)://host[:port]/path[?query][#hash]` shape
 * produced by the Node adapter and the Fetch standard. Falls back to a
 * `URL` parse for inputs that don't match (e.g. opaque schemes), so
 * correctness is preserved even when the fast path doesn't apply.
 *
 * Security: an authority containing `\`, `?` or `#` (e.g. a Host header of
 * `h\health?`) makes a raw slice disagree with the WHATWG pathname that
 * `except()` and other middleware compute, so those inputs fall back to a
 * real `URL` parse and every consumer sees the same path.
 */
function getPathnameFast(url: string): string {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return new URL(url).pathname;
  const pathStart = url.indexOf("/", schemeEnd + 3);
  for (let i = schemeEnd + 3, end = pathStart === -1 ? url.length : pathStart; i < end; i++) {
    const c = url.charCodeAt(i);
    if (c === 92 /* \ */ || c === 63 /* ? */ || c === 35 /* # */) {
      return new URL(url).pathname;
    }
  }
  if (pathStart === -1) return "/";
  let end = url.length;
  const q = url.indexOf("?", pathStart);
  if (q !== -1) end = q;
  const h = url.indexOf("#", pathStart);
  if (h !== -1 && h < end) end = h;
  return url.slice(pathStart, end);
}

/**
 * Extract the WHATWG origin (`scheme://host[:port]`) from an absolute
 * `http`/`https` URL or Origin-header value without constructing a `URL`.
 * Companion to {@link getPathnameFast}, used by the cross-origin guard on
 * state-changing requests.
 *
 * Returns `undefined` — signalling "fall back to `new URL(...).origin`" —
 * whenever the input is not in the trivially-normalized shape a `URL` parse
 * would return unchanged: non-`http(s)` schemes, uppercase characters
 * (scheme/host case-folding), userinfo (`user@host`, which `URL.origin`
 * strips), percent-escapes, non-ASCII hosts (IDNA/punycode), IPv6 literals
 * (zero-compression normalization), empty hosts, backslashes (URL treats
 * `\` as `/`), and explicit default ports (`:80` / `:443`, which
 * `URL.origin` elides). The fast path therefore never *disagrees* with the
 * WHATWG origin — it only answers when the answer is unambiguous.
 */
function getOriginFast(url: string): string | undefined {
  let hostStart: number;
  if (url.startsWith("http://")) hostStart = 7;
  else if (url.startsWith("https://")) hostStart = 8;
  else return undefined;
  // Find the end of the authority: first "/", "?", or "#" after the scheme.
  let end = url.length;
  for (let i = hostStart; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c === 47 /* / */ || c === 63 /* ? */ || c === 35 /* # */) {
      end = i;
      break;
    }
  }
  if (end === hostStart) return undefined; // empty host
  for (let i = hostStart; i < end; i++) {
    const c = url.charCodeAt(i);
    // Reject anything that could normalize differently under a real URL
    // parse: uppercase A-Z, userinfo "@", percent "%", IPv6 "[", backslash
    // "\", raw whitespace/controls, and all non-ASCII.
    if (
      (c >= 65 && c <= 90) /* A-Z */ ||
      c === 64 /* @ */ ||
      c === 37 /* % */ ||
      c === 91 /* [ */ ||
      c === 92 /* \ */ ||
      c <= 32 /* controls + space */ ||
      c >= 127 /* DEL + non-ASCII */
    ) {
      return undefined;
    }
  }
  const authority = url.slice(hostStart, end);
  const colon = authority.indexOf(":");
  if (colon !== -1) {
    const port = authority.slice(colon + 1);
    // Trailing ":" alone, an empty port, or a default port all normalize to
    // no port under URL — fall back rather than replicate that here. A
    // second ":" (malformed / IPv6-ish) also falls back.
    if (port.length === 0 || port.indexOf(":") !== -1) return undefined;
    if (
      (hostStart === 7 && port === "80") /* http default */ ||
      (hostStart === 8 && port === "443") /* https default */
    ) {
      return undefined;
    }
    // Port must be all digits; anything else is not trivially normalized.
    for (let i = 0; i < port.length; i++) {
      const c = port.charCodeAt(i);
      if (c < 48 || c > 57) return undefined;
    }
    // Leading zeros normalize away under URL ("0080" -> "80"), and ports
    // above 65535 make the URL constructor *throw* (the guard's malformed-
    // origin rejection) — both must take the exact WHATWG path.
    if (port.length > 1 && port.charCodeAt(0) === 48 /* 0 */) return undefined;
    if (port.length > 5 || (port.length === 5 && Number(port) > 65535))
      return undefined;
  }
  return url.slice(0, end);
}

/** A request-budget hook (`rateLimit()`, `loginThrottle()`) charged for a rejected request. */
type ValidationBudgetHook = (ctx: BaseContext<any, any>) => unknown;

/**
 * Key on a merged route {@link Hooks} bundle holding the request-budget hooks
 * to charge when request validation fails. Absent when the route has none, so
 * routes without a limiter pay one property read and nothing else.
 */
const VALIDATION_FAILURE_BUDGETS = Symbol("daloyjs.app.validationFailureBudgets");

/** Same registry key `_mergePreBodyWithEarlyRejections` uses to charge a budget once per request. */
const EARLY_REJECTIONS_CHARGED = Symbol.for("daloyjs.middleware.earlyRejectionsCharged");

/**
 * Run request validation and, when it fails, charge the route's request
 * budgets before the failure is reported.
 *
 * Validation sits between `preBody` (authentication) and `beforeHandle`
 * (where a limiter enforces). Without this, a request that authenticates and
 * then fails validation is answered before any limiter runs: it is never
 * counted, and after the budget is spent a correct credential still gets the
 * validation error while a wrong one gets `429`, which tells them apart.
 * Charging here closes both gaps; an exhausted budget's error replaces the
 * validation error.
 *
 * @returns The validated context, or a promise for it.
 * @throws The budget's rejection (for example `429`) when one is exhausted,
 *   otherwise the original validation error.
 */
function validateChargingBudgets(
  ctx: RequestContext,
  def: RouteDefinition<any, any, any, any>,
  opts: Parameters<typeof validateContext>[2],
  bodyLimitBytes: number,
  budgets: readonly ValidationBudgetHook[],
): BaseContext<any, any> | PromiseLike<BaseContext<any, any>> {
  const charge = async (err: unknown): Promise<never> => {
    const state = ctx.state as Record<PropertyKey, unknown>;
    let charged = state[EARLY_REJECTIONS_CHARGED] as Set<unknown> | undefined;
    if (!(charged instanceof Set)) {
      charged = new Set();
      state[EARLY_REJECTIONS_CHARGED] = charged;
    }
    for (const hook of budgets) {
      if (charged.has(hook)) continue;
      charged.add(hook);
      await hook(ctx as unknown as BaseContext<any, any>);
    }
    throw err;
  };
  let result: BaseContext<any, any> | PromiseLike<BaseContext<any, any>>;
  try {
    result = validateContext(ctx, def, opts, bodyLimitBytes);
  } catch (err) {
    return charge(err);
  }
  return isPromiseLike(result) ? Promise.resolve(result).catch(charge) : result;
}

function mergeHooks(layers: Hooks[]): Hooks {
  const pick = <K extends keyof Hooks>(key: K): NonNullable<Hooks[K]>[] =>
    layers
      .map((h) => h[key])
      .filter((f): f is NonNullable<Hooks[K]> => typeof f === "function");
  const requiredScopes = requiredScopesFromHooks(layers);
  const beforeHandle = mergeBeforeHandle(
    firstResponse(_orderBeforeHandleForReplay(layers)),
    requiredScopes,
  );
  const hooks: Hooks = {
    onRequest: chain(pick("onRequest")),
    preBody: _mergePreBodyWithEarlyRejections(layers),
    beforeHandle,
    afterHandle: pipeline(pick("afterHandle")),
    onError: firstResponse(pick("onError")),
    onSend: responsePipeline(pick("onSend")),
    onResponse: chain(pick("onResponse")),
  };
  stampRequiredScopes(hooks, requiredScopes);
  const budgets: ValidationBudgetHook[] = [];
  for (const layer of layers) {
    const list = (layer as Record<PropertyKey, unknown>)[EARLY_REJECTION_MARKER];
    if (!Array.isArray(list)) continue;
    for (const candidate of list) {
      if (typeof candidate === "function" && !budgets.includes(candidate as ValidationBudgetHook)) {
        budgets.push(candidate as ValidationBudgetHook);
      }
    }
  }
  if (budgets.length > 0) {
    (hooks as Record<PropertyKey, unknown>)[VALIDATION_FAILURE_BUDGETS] = budgets;
  }
  return hooks;
}

function requiredScopesFromHooks(layers: Hooks[]): string[] {
  const out: string[] = [];
  for (const hooks of layers) {
    const scopes = (hooks as Record<PropertyKey, unknown>)[
      REQUIRE_SCOPES_HOOK_MARKER
    ];
    if (!Array.isArray(scopes)) continue;
    for (const scope of scopes) {
      if (typeof scope === "string" && !out.includes(scope)) out.push(scope);
    }
  }
  return out;
}

function stampRequiredScopes(hooks: Hooks, scopes: readonly string[]): void {
  if (scopes.length > 0) {
    (hooks as Record<PropertyKey, unknown>)[REQUIRE_SCOPES_HOOK_MARKER] = [
      ...scopes,
    ];
  }
}

function mergeBeforeHandle(
  beforeHandle: NonNullable<Hooks["beforeHandle"]> | undefined,
  requiredScopes: readonly string[],
): NonNullable<Hooks["beforeHandle"]> | undefined {
  if (!beforeHandle && requiredScopes.length === 0) return undefined;
  // No scope aggregation needed → return the inner fn as-is so the dispatch
  // hot path can use the single-fn fast path and avoid an extra closure +
  // microtask wrapper around a possibly-sync beforeHandle.
  if (requiredScopes.length === 0) return beforeHandle;
  return async (ctx) => {
    if (requiredScopes.length > 0) {
      const state = ctx.state as Record<string, unknown>;
      const prior = state[REQUIRE_SCOPES_AGGREGATE_KEY];
      const aggregate = Array.isArray(prior) ? [...(prior as string[])] : [];
      for (const scope of requiredScopes) {
        if (!aggregate.includes(scope)) aggregate.push(scope);
      }
      state[REQUIRE_SCOPES_AGGREGATE_KEY] = aggregate;
    }
    return beforeHandle?.(ctx);
  };
}

function responsePipeline(
  fns: NonNullable<Hooks["onSend"]>[],
): NonNullable<Hooks["onSend"]> | undefined {
  if (fns.length === 0) return undefined;
  if (fns.length === 1) return fns[0];
  return async (res, ctx) => {
    let current = res;
    for (const fn of fns) {
      const r = await fn(current, ctx);
      if (r instanceof Response) current = r;
    }
    return current;
  };
}

function serverConnectOrigins(
  servers: OpenAPIOptions["servers"] | undefined,
): string[] {
  if (!servers) return [];
  const origins: string[] = [];
  for (const server of servers) {
    try {
      const url = new URL(server.url);
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !origins.includes(url.origin)
      ) {
        origins.push(url.origin);
      }
    } catch {
      // Relative server URLs are already covered by connect-src 'self'.
    }
  }
  return origins;
}

function scalarConfigurationWithPreferredAuth(
  configuration: ScalarReferenceConfiguration | undefined,
  schemes: OpenAPIOptions["securitySchemes"] | undefined,
): ScalarReferenceConfiguration | undefined {
  const preferredSecurityScheme = schemes ? Object.keys(schemes)[0] : undefined;
  if (!preferredSecurityScheme) return configuration;
  const authentication = configuration?.authentication;
  if (
    authentication &&
    typeof authentication === "object" &&
    !Array.isArray(authentication) &&
    "preferredSecurityScheme" in authentication
  ) {
    return configuration;
  }
  return {
    ...(configuration ?? {}),
    authentication: {
      ...(authentication &&
        typeof authentication === "object" &&
        !Array.isArray(authentication)
        ? authentication
        : {}),
      preferredSecurityScheme,
    },
  };
}

function finalizeResponse(
  res: Response,
  ctx: BaseContext<any, any> | undefined,
  hooks: Pick<Hooks, "onSend" | "onResponse">,
  stripFingerprint: boolean | string = true,
): Response | PromiseLike<Response> {
  let final = res;

  if (hooks.onSend !== undefined) {
    const sentResult = hooks.onSend(res, ctx);
    if (isPromiseLike(sentResult)) {
      return sentResult.then((sent) => {
        if (sent instanceof Response) final = sent;
        return finishFinalize(final, ctx, hooks, stripFingerprint);
      });
    }
    if (sentResult instanceof Response) final = sentResult;
  }

  return finishFinalize(final, ctx, hooks, stripFingerprint);
}

function finishFinalize(
  res: Response,
  ctx: BaseContext<any, any> | undefined,
  hooks: Pick<Hooks, "onResponse">,
  stripFingerprint: boolean | string,
): Response | PromiseLike<Response> {
  if (stripFingerprint) applyFingerprint(res, stripFingerprint);
  if (hooks.onResponse !== undefined) {
    const onResponseResult = hooks.onResponse(res, ctx);
    if (isPromiseLike(onResponseResult)) {
      return onResponseResult.then(() => res);
    }
  }
  return res;
}

/**
 * Build the per-request child logger bound to a request id, method, and a
 * sanitized URL. Never bind the raw request URL: query strings commonly carry
 * OAuth codes, API keys, and signed-URL tokens, so `sanitizeUrlForLog` keeps
 * origin + path and redacts sensitive query values.
 *
 * @param base - The App's root logger.
 * @param requestId - The id to bind (also sent as `x-request-id`).
 * @param request - The incoming request.
 * @returns A child logger for this request.
 */
function requestLogger(base: Logger, requestId: string, request: Request): Logger {
  return base.child({
    requestId,
    method: request.method,
    url: sanitizeUrlForLog(request.url),
  });
}

function isPromiseLike<T = unknown>(
  value: T | PromiseLike<T>,
): value is PromiseLike<T> {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as any).then === "function"
  );
}

/**
 * Allocation-free finalizer for the common case (no `onSend`/`onResponse`
 * hooks). Avoids the two `await undefined` microtasks per request that
 * dominate sub-millisecond dispatch overhead in the no-middleware
 * benchmark. Behaviour parity with {@link finalizeResponse}: only the
 * server-fingerprint headers are touched (see {@link applyFingerprint}).
 */
function finalizeFast(res: Response, stripFingerprint: boolean | string): Response {
  if (stripFingerprint) applyFingerprint(res, stripFingerprint);
  return res;
}

/**
 * Strip `Server`, then strip (`true`) or overwrite (string, the
 * `poweredBy` opt-in) `X-Powered-By`. Runs after `onSend`, so user hooks
 * cannot leak a stack header past it.
 */
function applyFingerprint(res: Response, mode: true | string): void {
  res.headers.delete("server");
  if (mode === true) res.headers.delete("x-powered-by");
  else res.headers.set("x-powered-by", mode);
}

function chain<F extends (...args: any[]) => any>(fns: F[]): F | undefined {
  if (fns.length === 0) return undefined;
  if (fns.length === 1) return fns[0];
  return (async (...args: any[]) => {
    for (const fn of fns) await fn(...args);
  }) as unknown as F;
}

function firstResponse<F extends (...args: any[]) => any>(
  fns: F[],
): F | undefined {
  if (fns.length === 0) return undefined;
  if (fns.length === 1) return fns[0];
  return (async (...args: any[]) => {
    for (const fn of fns) {
      const r = await fn(...args);
      if (r instanceof Response) return r;
      if (r !== undefined) refuseHookResult("hook", r);
    }
    return undefined;
  }) as unknown as F;
}

/**
 * Refuse a hook result that is neither nothing nor a `Response`.
 *
 * A guard written as `return { status: 401, body: ... }` looks like a
 * rejection but is not one: only a `Response` (or a thrown error) stops the
 * request. Silently ignoring the value would let the request through, so the
 * request fails with a `500` instead and the mistake is visible on first use.
 * `null` is tolerated as "nothing".
 *
 * @param phase - Hook phase, for the message.
 * @param value - What the hook returned.
 * @throws InternalError always, unless `value` is `null`.
 */
function refuseHookResult(phase: string, value: unknown): void {
  if (value === null) return;
  throw new InternalError(
    `A ${phase} hook returned a value that is not a Response. To reject a request, throw a typed ` +
      `error (for example UnauthorizedError) or return a Response; any other return value is not a ` +
      `rejection, so the request is refused instead of being let through.`,
  );
}

function pipeline<F extends (ctx: any, value: any) => any>(
  fns: F[],
): F | undefined {
  if (fns.length === 0) return undefined;
  if (fns.length === 1) return fns[0];
  return (async (ctx: any, value: any) => {
    let v = value;
    for (const fn of fns) {
      const r = await fn(ctx, v);
      if (r !== undefined) v = r;
    }
    return v;
  }) as unknown as F;
}

/**
 * Per-request response-side `set` object. Implemented as a class so every
 * instance shares one V8 hidden class — the previous {@link Object.defineProperty}
 * based factory installed fresh accessor descriptors on every request, which
 * forced V8 to treat each `ctx.set` as a unique shape and tanked inline-cache
 * sharing in `copyContextHeaders` and downstream hooks.
 *
 * `_h` is a public-but-underscored slot rather than a `#`-private field so
 * the compiled output stays target-agnostic; consumer code that reads
 * `ctx.set.headers` flows through the prototype getter and never sees it.
 * `touched` replaces the prior `SET_HEADERS_TOUCHED` symbol — same intent,
 * stable field offset.
 */
class LazyResponseSet {
  status: number | undefined = undefined;
  _h: Headers | undefined = undefined;
  touched: boolean = false;
  get headers(): Headers {
    const h = this._h;
    if (h !== undefined) return h;
    this.touched = true;
    return (this._h = new Headers());
  }
  set headers(v: Headers) {
    this._h = v;
    this.touched = true;
  }
}

function copyContextHeaders(ctx: BaseContext<any, any>, res: Response): void {
  const set = ctx.set as LazyResponseSet;
  if (set.touched !== true) return;
  set._h!.forEach((v, k) => {
    if (!res.headers.has(k)) res.headers.set(k, v);
  });
}

/**
 * Refuse a successful opaque hook response unless the route explicitly opts
 * out of response-body schema protection. Error/denial responses remain
 * available to authentication and authorization hooks without an opt-out.
 */
function assertAcknowledgedSuccessfulHookResponse(
  response: Response,
  def: RouteDefinition<any, any, any, any>,
  phase: "preBody" | "beforeHandle",
): void {
  if (
    response.status >= 400 ||
    def.acknowledgeNoResponseBodySchema === true ||
    isSchemaValidatedResponse(response)
  ) {
    return;
  }
  throw new InternalError(
    `Raw ${phase} Response refused: set acknowledgeNoResponseBodySchema: true on the route ` +
    "to explicitly accept that its successful response body bypasses schema validation.",
  );
}

function hasRequestSchema(
  request: RequestSchemas | undefined,
  key: keyof RequestSchemas,
): boolean {
  return !!request && !!request[key];
}

/**
 * Identify registered routes whose successful (`2xx`, excluding the
 * body-less `204`/`205`) responses declare no `body` schema.
 *
 * Response-body validation — and the OWASP API3 ("Broken Object Property
 * Level Authorization") output filtering that strips fields a handler
 * returns but the contract does not declare — only runs when a response
 * `body` schema is present. A `2xx` response without one therefore ships
 * whatever the handler returns verbatim: a stray `passwordHash` or a
 * spread ORM row would leak. This helper surfaces those routes so the gap
 * is visible rather than silent.
 *
 * It powers both the `daloy doctor` `audit.response.bodySchema` finding and
 * the development-mode boot warning emitted on the first request. The result
 * is advisory — a route may legitimately return no body — so callers treat
 * it as a `warn`, never a hard error. Routes that set
 * `acknowledgeNoResponseBodySchema: true` (including the framework-mounted
 * docs, AsyncAPI, health, and metrics routes, whose bodies DaloyJS itself
 * serializes) are skipped: the missing schema is declared intentional.
 *
 * @param routes - Route definitions to inspect (typically `app.routes`).
 * @returns One entry per offending route with the affected `2xx` status codes.
 * @since 0.40.0
 */
export function findRoutesMissingResponseBodySchema(
  routes: readonly Pick<
    RouteDefinition<any, any, any, any>,
    "method" | "path" | "responses" | "acknowledgeNoResponseBodySchema"
  >[],
): Array<{ method: string; path: string; statuses: number[] }> {
  const offending: Array<{ method: string; path: string; statuses: number[] }> =
    [];
  for (const route of routes) {
    if (route.acknowledgeNoResponseBodySchema === true) continue;
    const statuses: number[] = [];
    const responses = route.responses as Record<
      number,
      { body?: unknown } | undefined
    >;
    for (const key of Object.keys(responses)) {
      const status = Number(key);
      // Only successful responses can carry an over-exposing body, and 204/205
      // are body-less by HTTP semantics so they are never flagged.
      if (!Number.isInteger(status) || status < 200 || status > 299) continue;
      if (status === 204 || status === 205) continue;
      const spec = responses[status];
      if (spec && spec.body === undefined) statuses.push(status);
    }
    if (statuses.length > 0) {
      statuses.sort((a, b) => a - b);
      offending.push({ method: route.method, path: route.path, statuses });
    }
  }
  return offending;
}

/**
 * Stable-shape per-request context. All fields are initialised in fixed
 * order in the constructor so every dispatched request produces an instance
 * with the same V8 hidden class — replacing the prior object-literal +
 * {@link Object.defineProperty} pattern, which gave each request a unique
 * shape and forced inline-cache misses through every downstream hook.
 *
 * `query` / `headers` are prototype getters that either return the value
 * already stored on `_q` / `_h` (set eagerly by schema validation) or
 * materialise it lazily from the captured builder closure on first read.
 * The `_qSet` / `_hSet` flags distinguish "validated, value cached" from
 * "not yet read" so setters from user hooks remain observable.
 */
class RequestContext {
  request: Request;
  params: any;
  body: any = undefined;
  state: any;
  set: LazyResponseSet;
  routePath: string | undefined = undefined;
  _q: any = undefined;
  _qBuilder: (() => any) | undefined = undefined;
  _qSet: boolean = false;
  _h: any = undefined;
  _hBuilder: (() => any) | undefined = undefined;
  _hSet: boolean = false;
  constructor(request: Request, params: any, state: any, set: LazyResponseSet) {
    this.request = request;
    this.params = params;
    this.state = state;
    this.set = set;
  }
  get query(): any {
    if (this._qSet) return this._q;
    const b = this._qBuilder;
    this._qSet = true;
    return (this._q = b !== undefined ? b() : undefined);
  }
  set query(v: any) {
    this._q = v;
    this._qSet = true;
  }
  get headers(): any {
    if (this._hSet) return this._h;
    const b = this._hBuilder;
    this._hSet = true;
    return (this._h = b !== undefined ? b() : undefined);
  }
  set headers(v: any) {
    this._h = v;
    this._hSet = true;
  }
}

/**
 * Minimal bootstrap context for the cold dispatch path (404 / 405 and errors
 * thrown before a route context exists). `query` and `headers` are
 * materialized lazily: the common `onError` / `onSend` hook reads
 * `requestId` / the request and never touches them, so a 404 GET skips
 * `new URL(...)`, `Object.fromEntries`, and the `Headers.forEach` walk.
 * Setters preserve write semantics for hooks that reassign these fields.
 */
function coldPathContext(
  request: Request,
  requestUrl: string,
  decorations: Record<string, unknown>,
  requestId: string,
  log: Logger,
  stampRequestId: boolean,
): BaseContext<any, any> {
  let _query: Record<string, unknown> | undefined;
  let _headers: Record<string, unknown> | undefined;
  const ctx = {
    request,
    params: {},
    get query() {
      if (_query !== undefined) return _query as any;
      const qi = requestUrl.indexOf("?");
      if (qi === -1) return (_query = {}) as any;
      const hi = requestUrl.indexOf("#", qi + 1);
      const qs =
        hi === -1 ? requestUrl.slice(qi + 1) : requestUrl.slice(qi + 1, hi);
      return (_query = queryToObject(new URLSearchParams(qs))) as any;
    },
    set query(v: any) {
      _query = v;
    },
    get headers() {
      return (_headers ??= headersToObject(request.headers)) as any;
    },
    set headers(v: any) {
      _headers = v;
    },
    body: undefined,
    state: { ...decorations, requestId, log },
    set: new LazyResponseSet(),
    // Cast through `unknown`: this is a deliberately minimal bootstrap
    // context (no user state populated yet), so it must compile even when a
    // consumer augments `AppState`.
  } as unknown as BaseContext<any, any>;
  // The error-path caller stamps `x-request-id` on the response itself, so
  // it skips this and never materializes the lazy `Headers`.
  if (stampRequestId) ctx.set.headers.set("x-request-id", requestId);
  return ctx;
}

function createPreBodyContext(
  request: Request,
  getUrl: () => URL,
  rawParams: Record<string, string>,
): RequestContext {
  let headersObj: Record<string, string> | undefined;
  let queryObj: Record<string, string | string[]> | undefined;
  const ctx = new RequestContext(request, rawParams, {}, new LazyResponseSet());
  ctx._hBuilder = () => (headersObj ??= headersToObject(request.headers));
  ctx._qBuilder = () => (queryObj ??= queryToObject(getUrl().searchParams));
  return ctx;
}

function validateContext(
  ctx: RequestContext,
  def: RouteDefinition<any, any, any, any>,
  opts: {
    allowedContentTypes?: string[];
    multipart?: AppOptions["multipart"];
    jsonMaxKeys?: number;
    jsonMaxDepth?: number;
  },
  bodyLimitBytes: number,
): BaseContext<any, any> | PromiseLike<BaseContext<any, any>> {
  const hasHeadersSchema = !!def.request?.headers;
  const hasQuerySchema = !!def.request?.query;
  const request = ctx.request;
  const rawParams = ctx.params;
  const buildHeaders = (): Record<string, string> => ctx.headers;
  const buildQuery = (): Record<string, string | string[]> => ctx.query;

  const hasSchema =
    def.request?.params ||
    def.request?.query ||
    def.request?.headers ||
    def.request?.body;

  const finishContext = (): BaseContext<any, any> =>
    ctx as unknown as BaseContext<any, any>;

  if (!hasSchema) {
    return finishContext();
  }

  // Sync-first validation pipeline. Each step calls the Standard Schema
  // validator directly (same pattern as serializeResult) so a sync validator
  // — the overwhelmingly common case with Zod — never touches the microtask
  // queue; only a genuinely async validator (or a streaming body read)
  // suspends, and only from that step onward. Order and error semantics are
  // identical to the previous implementation: params -> query -> headers ->
  // body, each throwing the same ValidationError on failure.
  type Ctx = BaseContext<any, any>;
  type StdResult = { issues?: unknown; value?: unknown };
  const applyChecked = (
    r: StdResult,
    part: "params" | "query" | "headers" | "body",
  ): unknown => {
    if (r.issues) throw new ValidationError(part, toIssues(r.issues as any));
    return r.value;
  };

  const validateBodyAndFinish = (raw: unknown): Ctx | PromiseLike<Ctx> => {
    const r = def.request!.body!["~standard"].validate(raw);
    if (isPromiseLike(r)) {
      return r.then((resolved) => {
        ctx.body = applyChecked(resolved as StdResult, "body");
        return finishContext();
      });
    }
    ctx.body = applyChecked(r as StdResult, "body");
    return finishContext();
  };

  const stepBody = (): Ctx | PromiseLike<Ctx> => {
    if (!def.request?.body) return finishContext();
    const ct = (request.headers.get("content-type") ?? "").toLowerCase();
    const allowed = def.accepts ??
      opts.allowedContentTypes ?? [
        "application/json",
        "application/x-www-form-urlencoded",
        "multipart/form-data",
      ];
    if (!contentTypeAllowed(ct, allowed)) {
      throw new UnsupportedMediaTypeError(ct || "(none)", allowed);
    }
    // Refuse an over-limit *declared* length here, before soliciting the body.
    // `readBodyLimited` already makes the identical check on the identical
    // boundary, so this changes no outcome — it is load-bearing purely for
    // ordering, so that an adapter deferring `Expect: 100-continue` (see
    // {@link DALOY_REQUEST_BODY_SOLICIT}) never invites bytes this request was
    // always going to be refused for. Kept below the content-type check so a
    // wrong media type still answers `415` rather than `413`, as before.
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const declaredBytes = Number(declared);
      if (
        Number.isFinite(declaredBytes) &&
        declaredBytes > bodyLimitBytes
      ) {
        throw new PayloadTooLargeError(bodyLimitBytes);
      }
    }
    (request as unknown as { [DALOY_REQUEST_BODY_SOLICIT]?: () => void })[
      DALOY_REQUEST_BODY_SOLICIT
    ]?.();
    const raw = readBody(
      request,
      ct,
      bodyLimitBytes,
      opts.multipart,
      opts.jsonMaxKeys,
      opts.jsonMaxDepth,
    );
    if (isPromiseLike(raw)) return raw.then(validateBodyAndFinish);
    return validateBodyAndFinish(raw);
  };

  const stepHeaders = (): Ctx | PromiseLike<Ctx> => {
    if (!hasHeadersSchema) return stepBody();
    const r = def.request!.headers!["~standard"].validate(buildHeaders());
    if (isPromiseLike(r)) {
      return r.then((resolved) => {
        ctx.headers = applyChecked(resolved as StdResult, "headers");
        return stepBody();
      });
    }
    ctx.headers = applyChecked(r as StdResult, "headers");
    return stepBody();
  };

  const stepQuery = (): Ctx | PromiseLike<Ctx> => {
    if (!hasQuerySchema) return stepHeaders();
    const r = def.request!.query!["~standard"].validate(buildQuery());
    if (isPromiseLike(r)) {
      return r.then((resolved) => {
        ctx.query = applyChecked(resolved as StdResult, "query");
        return stepHeaders();
      });
    }
    ctx.query = applyChecked(r as StdResult, "query");
    return stepHeaders();
  };

  if (def.request?.params) {
    const r = def.request.params["~standard"].validate(rawParams);
    if (isPromiseLike(r)) {
      return r.then((resolved) => {
        ctx.params = applyChecked(resolved as StdResult, "params");
        return stepQuery();
      });
    }
    ctx.params = applyChecked(r as StdResult, "params");
  }
  return stepQuery();
}

function headersToObject(h: Headers): Record<string, string> {
  const o: Record<string, string> = {};
  h.forEach((v, k) => {
    if (isForbiddenObjectKey(k)) return;
    o[k] = v;
  });
  return o;
}

function queryToObject(s: URLSearchParams): Record<string, string | string[]> {
  const o: Record<string, string | string[]> = {};
  for (const key of new Set(s.keys())) {
    // Spring4Shell-style defense: never bind attacker-controlled keys named
    // __proto__ / constructor / prototype as own properties on the parsed
    // query object — they would survive downstream `{...query}` spreads and
    // shallow merges. See isForbiddenObjectKey in src/security.ts.
    if (isForbiddenObjectKey(key)) continue;
    const all = s.getAll(key);
    o[key] = all.length > 1 ? all : (all[0] as string);
  }
  return o;
}

function toIssues(
  issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<any> }>,
) {
  return issues.map((i) => ({
    message: i.message,
    path: (i.path ?? [])
      .map((p) =>
        typeof p === "object" && p && "key" in p ? (p as any).key : p,
      )
      .join("."),
  }));
}

/** Shared decoder for request-body text. Allocating one per request is wasted work. */
const TEXT_DECODER = new TextDecoder();

/**
 * Strict decoder for bodies the framework parses itself (JSON, urlencoded,
 * text). RFC 8259 §8.1 requires UTF-8 for JSON; a lenient decode would turn
 * malformed sequences into U+FFFD and hand the result to the schema as if
 * the client had sent it, which lets an encoding-level smuggle past a WAF
 * or proxy that read the raw bytes differently. The MCP handler already
 * refuses such bodies; this keeps route bodies on the same rule.
 */
const STRICT_TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Decode body bytes as UTF-8 or answer `400` when they are not well-formed. */
function decodeBodyUtf8(bytes: Uint8Array): string {
  try {
    return STRICT_TEXT_DECODER.decode(bytes);
  } catch {
    throw new BadRequestError("Request body is not valid UTF-8");
  }
}

/**
 * Synchronous fast path for {@link readBodyLimited}: returns the adapter's
 * pre-buffered body bytes when they are available on the request via
 * {@link DALOY_REQUEST_RAW_BODY}, or `undefined` when the caller must fall
 * back to the async streaming read. Runs the exact same Content-Length
 * validation and size-limit checks (in the same order, throwing the same
 * errors) as `readBodyLimited`, so the security posture is identical — the
 * only difference is that a symbol-cache hit never touches the microtask
 * queue.
 *
 * @throws {BadRequestError} When `Content-Length` is present but invalid.
 * @throws {PayloadTooLargeError} When the declared or actual size exceeds `limit`.
 */
function contentTypeAllowed(contentType: string, allowed: readonly string[]): boolean {
  const essence = mediaTypeEssence(contentType);
  if (essence.length === 0) return false;
  for (const entry of allowed) {
    if (mediaTypeEssence(entry) === essence) return true;
  }
  return false;
}

function readBodyBytesFast(
  req: Request,
  limit: number,
): Uint8Array | undefined {
  const cl = req.headers.get("content-length");
  if (cl) {
    const n = Number(cl);
    if (!Number.isFinite(n) || n < 0)
      throw new BadRequestError("Invalid Content-Length");
    if (n > limit) throw new PayloadTooLargeError(limit);
  }
  const cached = (req as unknown as Record<symbol, unknown>)[
    DALOY_REQUEST_RAW_BODY
  ];
  if (cached instanceof Uint8Array) {
    if (cached.byteLength > limit) throw new PayloadTooLargeError(limit);
    return cached;
  }
  return undefined;
}

function parseJsonBodyBytes(
  bytes: Uint8Array,
  maxKeys: number,
  maxDepth: number,
): unknown {
  if (bytes.byteLength === 0) return undefined;
  const text = decodeBodyUtf8(bytes);
  // Use the limited parser when limits are enabled; falls back to safe behavior
  // when limits are disabled (0 / negative).
  return safeJsonParseLimited(text, maxKeys, maxDepth);
}

function parseUrlencodedBodyBytes(bytes: Uint8Array): Record<string, string> {
  const params = new URLSearchParams(decodeBodyUtf8(bytes));
  // Same Spring4Shell-class defense as queryToObject: Object.fromEntries
  // would set __proto__ / constructor / prototype as own properties.
  const out: Record<string, string> = {};
  for (const [k, v] of params) {
    if (isForbiddenObjectKey(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Read and parse a request body according to its content type. Plain
 * (non-`async`) on purpose: when the adapter pre-buffered the body bytes
 * (the common JSON POST case on Node), the parse completes synchronously and
 * the caller stays on the sync dispatch fast path. Falls back to the
 * streaming `readBodyLimited` promise otherwise. All parsing keeps the
 * prototype-pollution-safe semantics of the previous implementation.
 */
function readBody(
  req: Request,
  ct: string,
  limit: number,
  multipart?: AppOptions["multipart"],
  jsonMaxKeys = 10_000,
  jsonMaxDepth = 50,
): unknown | Promise<unknown> {
  if (isJsonMediaType(ct)) {
    const fast = readBodyBytesFast(req, limit);
    if (fast !== undefined)
      return parseJsonBodyBytes(fast, jsonMaxKeys, jsonMaxDepth);
    return readBodyLimited(req, limit).then((b) =>
      parseJsonBodyBytes(b, jsonMaxKeys, jsonMaxDepth),
    );
  }
  if (mediaTypeEssence(ct) === "application/x-www-form-urlencoded") {
    const fast = readBodyBytesFast(req, limit);
    if (fast !== undefined) return parseUrlencodedBodyBytes(fast);
    return readBodyLimited(req, limit).then(parseUrlencodedBodyBytes);
  }
  return readBodySlow(req, ct, limit, multipart);
}

async function readBodySlow(
  req: Request,
  ct: string,
  limit: number,
  multipart?: AppOptions["multipart"],
): Promise<unknown> {
  if (mediaTypeEssence(ct) === "multipart/form-data") {
    // Fast-fail on an honestly-declared oversize body.
    const cl = req.headers.get("content-length");
    if (cl && Number(cl) > limit) {
      throw new PayloadTooLargeError(limit);
    }
    // Then cap the ACTUAL bytes before handing them to the platform
    // formData() parser. Content-Length is not a sufficient gate on its own: a
    // chunked upload sends none, and a lying small value slips past the check —
    // in both cases the platform parser would otherwise buffer the whole body
    // in memory on runtimes whose adapter does not cap at the socket layer
    // (Workers / Deno / Vercel). `readBodyLimited` streams the body and
    // throws `PayloadTooLargeError` the instant it exceeds `limit`; we then
    // re-parse the bounded bytes with the standard `formData()` parser. This is
    // Web-standard only (`Request` + `formData`), so it stays runtime-portable.
    const bytes = await readBodyLimited(req, limit);
    // The `ct` argument is lower-cased by the caller for case-insensitive
    // media-type matching, but multipart boundaries are case-SENSITIVE (RFC
    // 2046 §5.1.1). Reconstructing the Request with the lower-cased boundary
    // would stop it matching the delimiter in the raw body, so the platform
    // parser throws and every upload from a client that uses a mixed-case
    // boundary — Chromium/WebKit browsers (`----WebKitFormBoundary…`) and curl
    // (`------------------------…`) — fails. Re-read the ORIGINAL-case
    // Content-Type header to preserve the boundary verbatim.
    const rawContentType = req.headers.get("content-type") ?? ct;
    let fd: FormData;
    try {
      fd = await new Request(req.url, {
        method: "POST",
        headers: { "content-type": rawContentType },
        body: bytes as BodyInit,
      }).formData();
    } catch {
      // A body the platform parser cannot read is a malformed client request,
      // not a server fault: surface it as an RFC 9457 400 rather than letting
      // the raw parser TypeError bubble up as a generic 500 (which would also
      // pollute server-error monitoring with client-controlled input).
      throw new BadRequestError("Malformed multipart/form-data body");
    }
    const out: Record<string, unknown> = {};
    let fields = 0;
    let files = 0;
    (fd as any).forEach((v: unknown, k: string) => {
      fields++;
      const isFile =
        v != null &&
        typeof v === "object" &&
        typeof (v as Blob).size === "number" &&
        typeof (v as Blob).arrayBuffer === "function";
      if (isFile) {
        files++;
        if (
          multipart?.maxFileBytes !== undefined &&
          (v as Blob).size > multipart.maxFileBytes
        ) {
          throw new PayloadTooLargeError(multipart.maxFileBytes);
        }
      }
      // Spring4Shell-class defense (see isForbiddenObjectKey): drop fields
      // whose name would land on a prototype-pollution sink. They still count
      // toward the maxFields / maxFiles limits above so an attacker can't use
      // them to bypass DoS caps.
      if (isForbiddenObjectKey(k)) return;
      out[k] = v;
    });
    if (multipart?.maxFields !== undefined && fields > multipart.maxFields) {
      throw new BadRequestError(
        `Too many form fields (${fields} > ${multipart.maxFields})`,
      );
    }
    if (multipart?.maxFiles !== undefined && files > multipart.maxFiles) {
      throw new BadRequestError(
        `Too many file uploads (${files} > ${multipart.maxFiles})`,
      );
    }
    return out;
  }
  const bytes = await readBodyLimited(req, limit);
  return decodeBodyUtf8(bytes);
}

/**
 * Validate and normalize a route's RFC 8594 `sunset` value to an IMF-fixdate
 * (HTTP date) string. Accepts an ISO-8601/parseable string or a `Date`.
 * Throws at registration time when the value cannot be parsed into a valid
 * date so a typo never silently ships a malformed `Sunset` header.
 *
 * @internal
 */
function normalizeSunset(
  value: string | Date,
  method: string,
  path: string,
): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(
      `app.route(): invalid sunset date for ${method} ${path}: ` +
      `${JSON.stringify(value)}. Provide an ISO-8601 string, an HTTP date, ` +
      `or a Date instance.`,
    );
  }
  return date.toUTCString();
}

function serializeResult(
  result: { status: number; body: unknown; headers?: Record<string, string> },
  def: RouteDefinition<any, any, any, any>,
  validateResponses: boolean,
  lightOk = false,
): Response | PromiseLike<Response> {
  const spec = def.responses[result.status];
  if (!spec) {
    throw new InternalError(
      `Handler returned status ${result.status} which is not declared in responses for ${def.method} ${def.path}`,
    );
  }

  // `outputBody` is the value actually serialized onto the wire. It defaults
  // to the raw handler return, but when response-body validation runs it is
  // replaced with the validator's parsed `value` (e.g. a Zod object with
  // unknown keys stripped). This closes the OWASP API3 "excessive data
  // exposure" hole: a handler that returns extra fields not declared in the
  // response schema must not leak them — only declared fields are emitted,
  // exactly as the OpenAPI contract and the security docs promise. Schemas
  // that opt into pass-through (e.g. Zod `.passthrough()`) keep their extra
  // keys because the validator itself returns them in `value`.
  const finish = (outputBody: unknown) => {
    const headers = new Headers(result.headers);
    const explicitCt = headers.get("content-type");
    const treatAsJson = !explicitCt || explicitCt.includes("application/json");
    if (!explicitCt) headers.set("content-type", "application/json");

    // Deprecation lifecycle headers. A route with an explicit RFC 8594
    // `sunset` date is implicitly deprecated. Never overwrite a value the
    // handler set deliberately.
    if (def.deprecated === true || def.sunset !== undefined) {
      if (!headers.has("deprecation")) headers.set("deprecation", "true");
      if (def.sunset !== undefined && !headers.has("sunset")) {
        headers.set("sunset", def.sunset as string);
      }
    }

    let body: BodyInit | null;
    let rawBody: Uint8Array | null = null;
    let isStream = false;
    if (outputBody === undefined || outputBody === null) {
      body = null;
    } else if (!treatAsJson && typeof outputBody === "string") {
      const bytes = TEXT_ENCODER.encode(outputBody);
      setContentLength(headers, bytes.byteLength);
      body = bytes;
      rawBody = bytes;
    } else if (!treatAsJson && outputBody instanceof Uint8Array) {
      setContentLength(headers, outputBody.byteLength);
      body = outputBody as BodyInit;
      rawBody = outputBody;
    } else if (!treatAsJson && outputBody instanceof ArrayBuffer) {
      setContentLength(headers, outputBody.byteLength);
      body = outputBody as BodyInit;
      rawBody = new Uint8Array(outputBody);
    } else if (!treatAsJson && (outputBody as any) instanceof ReadableStream) {
      body = outputBody as BodyInit;
      isStream = true;
    } else {
      const bytes = TEXT_ENCODER.encode(JSON.stringify(outputBody));
      setContentLength(headers, bytes.byteLength);
      body = bytes;
      rawBody = bytes;
    }
    // Node-adapter hot path (opt-in via DALOY_LIGHT_RESPONSE_OK on the
    // incoming request): skip the ~2µs undici Response construction. Only
    // buffer-backed bodies qualify — streams keep the real Response so the
    // adapter's stream plumbing is untouched.
    if (lightOk && !isStream) {
      return new LightResponse(
        result.status,
        headers,
        rawBody,
      ) as unknown as Response;
    }
    const response = new Response(body, { status: result.status, headers });
    if (!isStream) {
      (response as any)[DALOY_RAW_BODY] = rawBody;
    }
    return response;
  };

  if (validateResponses && spec.body) {
    // Call the Standard Schema validator directly so a sync validator
    // stays on the sync fast path. The public `validate()` helper always
    // returns a Promise (stable API surface), but here we own the schema
    // and can branch on whether validation actually needed to suspend.
    const r = spec.body["~standard"].validate(result.body);
    if (isPromiseLike(r)) {
      return r.then((resolved) => {
        if (resolved.issues) {
          throw new InternalError(
            `Response body for ${def.method} ${def.path} failed schema validation: ${resolved.issues
              .map((i: { message: string }) => i.message)
              .join("; ")}`,
          );
        }
        // Serialize the validated (and, for object schemas, key-stripped)
        // value so undeclared fields never reach the client.
        return finish((resolved as { value: unknown }).value);
      });
    } else {
      if ((r as any).issues) {
        throw new InternalError(
          `Response body for ${def.method} ${def.path} failed schema validation: ${(
            r as any
          ).issues
            .map((i: any) => i.message)
            .join("; ")}`,
        );
      }
      return finish((r as { value: unknown }).value);
    }
  }

  return finish(result.body);
}

function setContentLength(headers: Headers, byteLength: number): void {
  if (!headers.has("content-length"))
    headers.set("content-length", String(byteLength));
}

function mockResponseFor(def: RouteDefinition<any, any, any, any>) {
  const statuses = Object.keys(def.responses).map(Number).sort();
  const status = statuses.find((s) => s >= 200 && s < 300) ?? statuses[0];
  if (status === undefined)
    throw new InternalError("Mock mode: no responses declared");
  const spec = def.responses[status]!;
  const example =
    spec.examples && Object.values(spec.examples)[0] !== undefined
      ? Object.values(spec.examples)[0]
      : null;
  return { status, body: example };
}

/**
 * Fire an adapter's request abort hook (see {@link DALOY_REQUEST_ABORT}) if the
 * request shim exposes one. Called as a method so `this` stays bound to the
 * request. A no-op when the hook is absent (platform-managed `Request.signal`
 * or a direct `app.fetch()` caller), so the caller must not depend on the
 * signal actually firing.
 *
 * @param request - The in-flight request whose signal should be aborted.
 * @param reason - Abort reason surfaced on `request.signal.reason`.
 */
function abortRequest(request: Request, reason: unknown): void {
  const hooked = request as unknown as {
    [DALOY_REQUEST_ABORT]?: (reason: unknown) => void;
  };
  hooked[DALOY_REQUEST_ABORT]?.(reason);
}

/**
 * Enforce {@link AppOptions.bodyLimitBytes} on every way a request body can be
 * read, so a route without a body schema cannot be handed an unbounded body.
 *
 * Lazy by design: nothing is refused until something reads the body, so a
 * route that ignores its body is never refused for it, and an
 * `Expect: 100-continue` header never changes the outcome (RFC 9110 §10.1.1).
 *
 * Installed in dispatch before any `onRequest` / `preBody` hook or raw handler
 * can read the request (schema routes included whenever such a hook exists).
 *
 * - No body (GET / HEAD, or `Content-Length: 0` with no stream): nothing to do.
 *   A `Content-Length: 0` that arrives with a body stream is still capped.
 * - Adapter pre-buffered bytes within the limit: nothing to wrap.
 * - Otherwise the read methods (`body`, `text`, `json`, `arrayBuffer`,
 *   `bytes`, `blob`, `formData`, `clone`) are shadowed on this instance. The
 *   first read refuses an over-limit declared `Content-Length` with `413`
 *   before any byte is solicited, then reads through a counting stream that
 *   errors with a `PayloadTooLargeError` past the limit. The object keeps its
 *   identity, so connection info and the abort hook keyed on it still work.
 * - Already wrapped (a global `onRequest` cap followed by the route's own
 *   limit, or the post-`preBody` re-check): the existing wrap's limit is
 *   retuned in place. Lowering also lazily re-caps the retained branch, so
 *   bytes buffered by an earlier `clone()` obey the new limit without
 *   reopening the locked native stream. Raising is safe because the
 *   counting stream compares against the live limit; a cached
 *   inflated body over the new limit still takes the fresh-wrap path so its
 *   reads throw `413`.
 */
function capRequestBody(request: Request, limit: number): void {
  const method = request.method;
  if (method === "GET" || method === "HEAD") return;
  const cached = (request as unknown as Record<symbol, unknown>)[
    DALOY_REQUEST_RAW_BODY
  ];
  const existing = (request as unknown as Record<symbol, unknown>)[
    DALOY_REQUEST_BODY_CAP
  ] as BodyCapState | undefined;
  if (existing !== undefined) {
    if (limit < existing.limit && existing.stream != null) {
      existing.stream = byteCappedStream(existing.stream, existing);
    }
    existing.limit = limit;
    if (!(cached instanceof Uint8Array) || cached.byteLength <= limit) return;
  } else if (cached instanceof Uint8Array && cached.byteLength <= limit) {
    return;
  }
  const declared = request.headers.get("content-length");
  const declaredBytes = declared === null ? undefined : Number(declared);
  // A declared `Content-Length: 0` is only trusted when there really is no
  // body: an in-process `app.fetch` / serverless caller can pair it with a
  // stream of any size, so that stream is counted like any other.
  if (declaredBytes === 0 && cached === undefined && readOriginalBody(request) === null) return;
  const state: BodyCapState = { limit };
  (request as unknown as Record<symbol, unknown>)[DALOY_REQUEST_BODY_CAP] = state;
  const stream = (): ReadableStream<Uint8Array> | null => {
    const rawCached = (request as unknown as Record<symbol, unknown>)[
      DALOY_REQUEST_RAW_BODY
    ];
    if (rawCached instanceof Uint8Array && rawCached.byteLength > state.limit) {
      throw new PayloadTooLargeError(state.limit);
    }
    if (declaredBytes !== undefined && Number.isFinite(declaredBytes) && declaredBytes > state.limit) {
      throw new PayloadTooLargeError(state.limit);
    }
    if (state.stream !== undefined) return state.stream;
    const original = readOriginalBody(request);
    state.stream = original === null ? null : byteCappedStream(original, state);
    return state.stream;
  };
  const bytes = async (): Promise<Uint8Array> => {
    const source = stream();
    if (source === null) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = source.getReader();
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };
  const contentType = (): string => request.headers.get("content-type") ?? "";
  Object.defineProperties(request, {
    body: { configurable: true, get: stream },
    bytes: { configurable: true, value: bytes },
    arrayBuffer: {
      configurable: true,
      value: async () => {
        const b = await bytes();
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
    },
    text: { configurable: true, value: async () => TEXT_DECODER.decode(await bytes()) },
    json: {
      configurable: true,
      value: async () => JSON.parse(TEXT_DECODER.decode(await bytes())),
    },
    blob: {
      configurable: true,
      value: async () => new Blob([(await bytes()) as BlobPart], { type: contentType() }),
    },
    formData: {
      configurable: true,
      value: async () =>
        new Request(request.url, {
          method: "POST",
          headers: { "content-type": contentType() },
          body: (await bytes()) as BodyInit,
        }).formData(),
    },
    clone: {
      configurable: true,
      value: () => {
        const source = stream();
        let theirs: ReadableStream<Uint8Array> | null = null;
        if (source !== null) {
          const [mine, other] = source.tee();
          state.stream = mine;
          theirs = other;
        }
        return new Request(request.url, {
          method,
          headers: request.headers,
          body: theirs,
          signal: request.signal,
          duplex: "half",
        } as RequestInit);
      },
    },
  });
}

/**
 * The request's own body stream, read through the prototype getter so an
 * instance already shadowed by {@link capRequestBody} is never wrapped twice.
 */
function readOriginalBody(request: Request): ReadableStream<Uint8Array> | null {
  let proto: object | null = Object.getPrototypeOf(request);
  while (proto !== null) {
    const desc = Object.getOwnPropertyDescriptor(proto, "body");
    if (desc !== undefined) {
      return (desc.get ? desc.get.call(request) : desc.value) as ReadableStream<Uint8Array> | null;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

/**
 * Wrap `source` in a stream that errors with a `413` once more than
 * `state.limit` bytes pass. The limit is read live so a later
 * {@link capRequestBody} call can retune it without re-wrapping. Pull-based
 * (`highWaterMark: 0`): nothing is read from the source until a consumer
 * reads, so creating it does not mark the body used (a `pipeThrough` would
 * start pumping at once and trip `bodyUsed` checks such as idempotency's).
 */
function byteCappedStream(
  source: ReadableStream<Uint8Array>,
  state: BodyCapState,
): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let seen = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= source.getReader();
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        seen += value.byteLength;
        if (seen > state.limit) {
          controller.error(new PayloadTooLargeError(state.limit));
          reader.cancel().catch(() => { });
          return;
        }
        controller.enqueue(value);
      },
      cancel(reason) {
        return reader ? reader.cancel(reason) : source.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/**
 * Per-request deadline for {@link AppOptions.requestTimeoutMs}, shared by the
 * hooks, the body read and the handler. Armed once (one timer) at the first
 * asynchronous step and cleared when dispatch finishes.
 *
 * On expiry the request's {@link DALOY_REQUEST_ABORT} hook fires first,
 * aborting `request.signal` with a `TimeoutError` `DOMException` (the same
 * reason shape as `AbortSignal.timeout()`) so cooperative downstream I/O
 * unwinds, and every step raced against the deadline rejects with a
 * {@link RequestTimeoutError}, so the client receives a `408` (or the
 * configured {@link AppOptions.requestTimeoutStatus}). A handler
 * stays attached to every raced step, so a late settle (including the
 * `AbortError` from the work it just cancelled) is never an unhandled
 * rejection. Steps are awaited one at a time, so a single pending slot is
 * enough and arming the deadline costs one timer and no promises.
 *
 * The step the deadline abandoned is kept: the timeout response does not stop
 * it, so the dispatcher defers request finalizers (lease release) and the
 * shutdown-drain decrement until it settles ({@link afterAbandonedStep}). A
 * step that never settles is released after
 * {@link ABANDONED_STEP_GRACE_FACTOR} times the deadline (capped at the
 * maximum timer delay), trading a bounded over-admission for a slot that
 * would otherwise leak for the life of the process.
 */
class RequestDeadline {
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly ms: number;
  private readonly status: RequestTimeoutStatus;
  private readonly request: Request;
  /** Set once the deadline has passed. */
  private expired = false;
  /** Rejects the step currently being awaited (steps run one at a time). */
  private rejectStep: ((reason: unknown) => void) | undefined;
  /** The step currently being awaited, or the one the deadline abandoned. */
  private pending: PromiseLike<unknown> | undefined;

  constructor(ms: number, request: Request, status: RequestTimeoutStatus) {
    this.ms = ms;
    this.status = status;
    this.request = request;
    this.timer = setTimeout(() => {
      this.expired = true;
      const reject = this.rejectStep;
      this.rejectStep = undefined;
      // Mark before the timeout response is built so lease-holding onSend
      // hooks see that the work is still running.
      if (reject !== undefined) markRequestAbandoned(request);
      abortRequest(
        request,
        new DOMException(`Request exceeded ${ms}ms`, "TimeoutError"),
      );
      reject?.(new RequestTimeoutError(ms, status));
    }, ms);
  }

  /** Settle with `step`, or reject with the timeout error if the deadline passes first. */
  race<T>(step: PromiseLike<T>): Promise<T> {
    if (this.expired) {
      // The step already started and will run on, so it is abandoned. Keep a
      // handler on it so its late settle is never an unhandled rejection.
      step.then(undefined, () => { });
      this.pending = step;
      this.rejectStep = undefined;
      markRequestAbandoned(this.request);
      return Promise.reject(new RequestTimeoutError(this.ms, this.status));
    }
    this.pending = step;
    return new Promise<T>((resolve, reject) => {
      this.rejectStep = reject;
      step.then(
        (value) => {
          this.rejectStep = undefined;
          if (!this.expired) this.pending = undefined;
          resolve(value);
        },
        (error: unknown) => {
          this.rejectStep = undefined;
          if (!this.expired) this.pending = undefined;
          reject(error);
        },
      );
    });
  }

  /** True when the deadline passed while a raced step was still running. */
  get abandonedStepPending(): boolean {
    return this.expired && this.pending !== undefined;
  }

  /**
   * Run `fn` exactly once, when the abandoned step settles or the grace window
   * ({@link ABANDONED_STEP_GRACE_FACTOR} x the deadline) elapses, whichever
   * comes first. Call only when {@link abandonedStepPending} is true.
   */
  afterAbandonedStep(fn: () => void): void {
    let done = false;
    const run = (): void => {
      if (done) return;
      done = true;
      clearTimeout(grace);
      fn();
    };
    const grace = setTimeout(
      run,
      Math.min(this.ms * ABANDONED_STEP_GRACE_FACTOR, MAX_TIMER_DELAY_MS),
    );
    const handle = grace as unknown as { unref?: () => void };
    if (typeof handle.unref === "function") handle.unref();
    Promise.resolve(this.pending).then(run, run);
  }

  /** Disarm the timer once dispatch is done. */
  clear(): void {
    clearTimeout(this.timer);
  }
}

/**
 * How long, as a multiple of `requestTimeoutMs`, request leases stay held for
 * a step the deadline abandoned that never settles. With the default 30s
 * deadline a hung handler holds its concurrency slot / idempotency reservation
 * for at most 5 minutes after its timeout response.
 */
const ABANDONED_STEP_GRACE_FACTOR = 10;

/** Largest delay `setTimeout` honors (2^31 - 1 ms); larger values fire at once. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Marker set on an error whose stack carries no incident information because
 * the same framework line throws it for every offending request — a rejected
 * *configuration* or *request shape*, not a fault in the app's code.
 *
 * `serializeErr` omits the stack for these. The stack is byte-identical on every
 * occurrence and points at framework internals, so logging it per request just
 * multiplies the volume an unauthenticated client can push into the error tier
 * (the expensive, alerting one) without telling an operator anything the
 * message does not already say.
 *
 * @internal
 */
const OMIT_STACK_IN_LOG = Symbol.for("daloyjs.error.omitStackInLog");

/**
 * True when `err` is the request's own abort: the signal's `reason` itself
 * (what `fetch()` rejects with), or an `AbortError` anywhere in a short
 * `cause` chain (what SDKs that wrap the abort throw). Deliberately does not
 * accept `TimeoutError`: an upstream call timing out is a server-side fault,
 * not a client disconnect.
 *
 * @param err - The error the handler or a hook threw.
 * @param reason - `request.signal.reason` of the aborted request.
 * @returns `true` only when the failure is attributable to the abort.
 */
function isCausedByAbort(err: unknown, reason: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4; depth++) {
    if (current === reason) return true;
    if (typeof current !== "object" || current === null) return false;
    if ((current as { name?: unknown }).name === "AbortError") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function serializeErr(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    if (
      (err as unknown as Record<PropertyKey, unknown>)[OMIT_STACK_IN_LOG] ===
      true
    ) {
      return { name: err.name, message: err.message };
    }
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      // One level: enough to show what a wrapped failure (a store outage
      // answered as 503, say) actually was.
      return {
        name: err.name,
        message: err.message,
        stack: err.stack,
        cause: { name: cause.name, message: cause.message, stack: cause.stack },
      };
    }
    return { name: err.name, message: err.message, stack: err.stack };
  }
  return { value: String(err) };
}

/**
 * Mark a WebSocket `beforeUpgrade` hook as performing authentication.
 *
 * App-level and group hooks never run on an upgrade request, so under
 * `app({ requireAuth: true })` or inside a `group(prefix, { auth })`,
 * `app.ws()` refuses to register a route unless its `beforeUpgrade` carries
 * this marker or the route passes `acknowledgeUnauthenticated: true`. Mark
 * only hooks that really reject unauthenticated callers (return a `401` /
 * `403` `Response`) before the 101 response.
 *
 * @param fn - The `beforeUpgrade` hook (mutated in place and returned).
 * @returns The same function, stamped with the auth marker.
 * @example
 * ```ts
 * app.ws("/feed", {
 *   allowedOrigins: "same-origin",
 *   beforeUpgrade: markWebSocketAuth((req) =>
 *     verify(req) ? undefined : new Response(null, { status: 401 })),
 *   open(c) { c.send("hi"); },
 * });
 * ```
 * @since 1.20.0
 */
export function markWebSocketAuth<F extends (...args: any[]) => unknown>(fn: F): F {
  if (typeof fn !== "function") {
    throw new TypeError("markWebSocketAuth(fn): fn must be a beforeUpgrade function.");
  }
  (fn as unknown as Record<symbol, unknown>)[AUTH_HOOK_MARKER] = true;
  return fn;
}

/** True when `fn` is a `beforeUpgrade` hook stamped by {@link markWebSocketAuth}. */
function isWebSocketAuthMarked(fn: unknown): boolean {
  return typeof fn === "function" && (fn as unknown as Record<symbol, unknown>)[AUTH_HOOK_MARKER] === true;
}

/**
 * Factory alias for `new App(options)`. Lets callers who prefer a
 * functional style (or who avoid `new`) write:
 *
 * ```ts
 * import { createApp } from "@daloyjs/core";
 *
 * const app = createApp({ openapi: { info: { title: "My API", version: "1.0.0" } }, docs: true });
 * ```
 *
 * Behaviour is identical to `new App(options)` — the alias exists purely
 * for ergonomics and matches the factory pattern used by Express, Fastify,
 * and Hono adapters.
 *
 * @param options - Same {@link AppOptions} accepted by the `App` constructor. Default: `{}`.
 * @returns A new {@link App} instance.
 * @since 0.3.0
 */
export function createApp(options: AppOptions = {}): App {
  return new App(options);
}
