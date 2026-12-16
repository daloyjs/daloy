/**
 * Built-in security & operational middleware.
 *
 * All middlewares return `Hooks` objects so they compose with `app.use(...)`,
 * groups, and per-route hooks identically.
 */

import type { Hooks, BaseContext, PreBodyContext } from "./types.js";
import { assertCookieAttributes, readRequestCookie, serializeCookie } from "./cookie.js";
import {
  TooManyRequestsError,
  ForbiddenError,
  InternalError,
  ServiceUnavailableError,
  HttpError,
} from "./errors.js";
import {
  isForbiddenObjectKey,
  parseBearerToken,
  randomId,
  sanitizeHeaderName,
  timingSafeEqual,
} from "./security.js";
import {
  getConnInfo,
  resolveClientIp,
  resolveForwardedClientIp,
  resolveForwardedTrust,
  stampForwardedTrust,
  resolveTrustedProxyMatchers,
  type BehindProxyConfig,
} from "./conn-info.js";
import { ipRateLimitIdentity, resolveIpv6Subnet, type IpMatcher } from "./ip-match.js";
import { markAuthPassed, stampAuthHook } from "./internal-auth.js";

// ---------- Request ID ----------

/** Options for {@link requestId}. */
export interface RequestIdOptions {
  /** Header name to read/write. Default: `"x-request-id"`. */
  header?: string;
  /** Trust an incoming header value (e.g. from a proxy). Default: false. */
  trustIncoming?: boolean;
  /** Override the random id generator. Default: 16-byte URL-safe base64. */
  generator?: () => string;
}

/**
 * Generate or accept a stable `X-Request-ID` for every request. The id is
 * stamped on `ctx.state.requestId`, mirrored on outgoing response headers,
 * and available to handlers/middleware for log correlation. Without
 * `trustIncoming` or a custom `generator`, it keeps the id the framework
 * already assigned, so the request logger's `requestId` matches the header.
 *
 * Pass `trustIncoming: true` only when the upstream proxy is trusted to
 * sanitize/replace the header — otherwise a client could pollute your logs
 * with arbitrary ids. Untrusted incoming values are also validated against
 * `^[A-Za-z0-9._-]{1,200}$` before being accepted.
 *
 * @example
 * ```ts
 * import { requestId } from "@daloyjs/core";
 * app.use(requestId({ trustIncoming: false }));
 * ```
 *
 * @param opts - Header name, trust flag, and custom id generator.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.1.0
 */
export function requestId(opts: RequestIdOptions = {}): Hooks {
  const header = (opts.header ?? "x-request-id").toLowerCase();
  const gen = opts.generator ?? randomId;
  return {
    preBody(ctx) {
      const incoming = opts.trustIncoming ? ctx.request.headers.get(header) : null;
      // Without a trusted incoming id or a custom generator, keep the id the
      // framework already assigned, so the request logger and the header agree
      // and no second id is generated.
      const existing = (ctx.state as Record<string, unknown>).requestId;
      const id =
        incoming && /^[A-Za-z0-9._-]{1,200}$/.test(incoming)
          ? incoming
          : opts.generator === undefined && typeof existing === "string" && existing.length > 0
            ? existing
            : gen();
      (ctx.state as Record<string, unknown>).requestId = id;
      ctx.set.headers.set(header, id);
    },
  };
}

// ---------- Secure headers (Helmet-equivalent defaults) ----------

/**
 * Object form of the `contentSecurityPolicy` option that enables per-request
 * nonces and Trusted Types. When this form is used the CSP header is built
 * fresh for every request so the nonce value can be injected into
 * `script-src` / `style-src`, and `ctx.state.cspNonce` is exposed for
 * handlers that render inline `<script nonce="...">` / `<style nonce="...">`.
 *
 * @since 0.12.0
 */
export interface CspDirectivesOptions {
  /**
   * CSP directive map. Keys are directive names (`default-src`,
   * `script-src`, ...); values are source lists. Strings are split on
   * whitespace. Empty arrays are skipped.
   */
  directives: Record<string, string | string[]>;
  /**
   * When true, generate a 128-bit base64url nonce per request, stash it
   * on `ctx.state.cspNonce`, and append `'nonce-<value>'` to the
   * `script-src` and `style-src` directives (only when those directives
   * are already declared).
   */
  nonce?: boolean;
  /**
   * Emit `require-trusted-types-for 'script'`. Pass an object with
   * `policies` to also emit a `trusted-types <policy-names...>` directive.
   */
  trustedTypes?: boolean | { policies?: string[] };
  /**
   * When set, append `report-to <group>` to the generated CSP header so
   * browsers POST violation reports to the named Reporting API endpoint.
   * Pair with {@link SecureHeadersOptions.reportingEndpoints} (or
   * {@link App.cspReportRoute}) to register the receiver.
   *
   * @since 0.20.0
   */
  reportTo?: string;
}

/** Options for {@link secureHeaders}. Every field can be disabled with `false`. */
export interface SecureHeadersOptions {
  /**
   * `Content-Security-Policy` value: a raw header string, a
   * {@link CspDirectivesOptions} object (enables nonces / Trusted Types),
   * or `false` to omit. Defaults to
   * `"default-src 'self'; frame-ancestors 'none'"`.
   */
  contentSecurityPolicy?: string | false | CspDirectivesOptions;
  /**
   * `Strict-Transport-Security` settings (`maxAgeSeconds` in seconds).
   * Defaults to `{ maxAgeSeconds: 31536000, includeSubDomains: true }`.
   */
  hsts?: { maxAgeSeconds: number; includeSubDomains?: boolean; preload?: boolean } | false;
  /**
   * `X-Frame-Options` value. Defaults to `"DENY"`. Disabling it with
   * `false` while the CSP also lacks `frame-ancestors` throws at
   * construction time (clickjacking guard).
   */
  frameOptions?: "DENY" | "SAMEORIGIN" | false;
  /** `Referrer-Policy` value. Defaults to `"no-referrer"`. */
  referrerPolicy?: string | false;
  /**
   * `Permissions-Policy` value. Defaults to
   * `"camera=(), microphone=(), geolocation=(), clipboard-write=()"`.
   */
  permissionsPolicy?: string | false;
  /** `Cross-Origin-Opener-Policy` value. Defaults to `"same-origin"`. */
  crossOriginOpenerPolicy?: string | false;
  /** `Cross-Origin-Resource-Policy` value. Defaults to `"same-origin"`. */
  crossOriginResourcePolicy?: string | false;
  /**
   * `Cross-Origin-Embedder-Policy` (COEP). Off by default because
   * `require-corp` breaks any cross-origin embed that has not opted in via
   * CORP or CORS — opt in explicitly when you want a
   * `crossOriginIsolated` document (enables `SharedArrayBuffer`,
   * high-resolution timers, and closes additional XS-Leaks side
   * channels). Recommended values: `"require-corp"` or
   * `"credentialless"`. See https://xsleaks.dev/docs/defenses/isolation-policies/coep/.
   *
   * @since 0.37.0
   */
  crossOriginEmbedderPolicy?: "require-corp" | "credentialless" | "unsafe-none" | false;
  /** Emit `X-Content-Type-Options: nosniff`. Defaults to `true`. */
  noSniff?: boolean;
  /**
   * Emit `X-XSS-Protection: 0` (disables the legacy XSS auditor, per
   * modern guidance). Defaults to `false` (header omitted).
   */
  xssProtection?: boolean;
  /**
   * Reporting API endpoint declarations rendered as the
   * `Reporting-Endpoints` response header (modern browsers) plus a
   * legacy `Report-To` JSON header for older Chromium versions. Keys are
   * group names; values are absolute URLs that accept POSTed reports.
   * Pair with {@link CspDirectivesOptions.reportTo} (or pass
   * `reportTo: "csp-endpoint"` here as a shortcut) to direct CSP
   * violation reports there.
   *
   * @since 0.20.0
   */
  reportingEndpoints?: Record<string, string>;
  /**
   * Shortcut: when set and {@link SecureHeadersOptions.contentSecurityPolicy}
   * is a directives object, append `report-to <reportTo>` to the CSP
   * header so violation reports land at the matching
   * `reportingEndpoints` URL.
   *
   * @since 0.20.0
   */
  reportTo?: string;
}

const CSP_NONCE_STATE = "cspNonce";

function generateCspNonce(): string {
  const cryptoApi: Crypto | undefined = (globalThis as any).crypto;
  if (!cryptoApi?.getRandomValues) {
    throw new Error(
      "secureHeaders(): WebCrypto is required to generate a CSP nonce. " +
      "Run on Node 20+, Bun, Deno, Cloudflare Workers, or Vercel."
    );
  }
  const nonceBytes = new Uint8Array(16);
  cryptoApi.getRandomValues(nonceBytes);
  let binary = "";
  for (let index = 0; index < nonceBytes.length; index++) {
    binary += String.fromCharCode(nonceBytes[index]!);
  }
  // base64url
  return btoa(binary).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function buildCspHeader(opt: CspDirectivesOptions, nonce: string | undefined): string {
  const entries: Record<string, string[]> = {};
  for (const [directiveName, directiveValue] of Object.entries(opt.directives)) {
    const list = Array.isArray(directiveValue)
      ? directiveValue.slice()
      : directiveValue.split(/\s+/).filter(Boolean);
    if (list.length > 0) entries[directiveName] = list;
  }
  if (opt.nonce && nonce) {
    const nonceSrc = `'nonce-${nonce}'`;
    for (const directiveName of ["script-src", "script-src-elem", "style-src", "style-src-elem"]) {
      if (entries[directiveName]) entries[directiveName]!.push(nonceSrc);
    }
  }
  if (opt.trustedTypes) {
    entries["require-trusted-types-for"] = ["'script'"];
    const trustedTypes = opt.trustedTypes;
    if (typeof trustedTypes === "object" && trustedTypes.policies?.length) {
      entries["trusted-types"] = trustedTypes.policies.slice();
    }
  }
  if (opt.reportTo) {
    entries["report-to"] = [opt.reportTo];
  }
  const parts: string[] = [];
  for (const [directiveName, sources] of Object.entries(entries)) {
    parts.push(`${directiveName} ${sources.join(" ")}`);
  }
  return parts.join("; ");
}

function cspSourceListHasValues(directiveValue: string | string[]): boolean {
  return Array.isArray(directiveValue)
    ? directiveValue.some((source) => source.trim().length > 0)
    : directiveValue.split(/\s+/).some((source) => source.length > 0);
}

/**
 * `true` when a `frame-ancestors` source list actually restricts framing. `*`
 * or a bare scheme (`https:`, `http:`, `data:`) lets any site frame the page,
 * so it is treated like a missing directive.
 */
function frameAncestorsRestricts(sources: readonly string[]): boolean {
  const values = sources.map((s) => s.trim().toLowerCase()).filter(Boolean);
  return values.length > 0 && !values.some((v) => v === "*" || /^[a-z][a-z0-9+.-]*:$/.test(v));
}

function cspStringHasFrameAncestors(csp: string): boolean {
  return csp.split(";").some((directivePart) => {
    const tokens = directivePart.trim().split(/\s+/).filter(Boolean);
    const directiveName = tokens[0];
    return (
      directiveName?.toLowerCase() === "frame-ancestors" &&
      frameAncestorsRestricts(tokens.slice(1))
    );
  });
}

function cspOptionsHaveFrameAncestors(csp: CspDirectivesOptions): boolean {
  for (const [directiveName, directiveValue] of Object.entries(csp.directives)) {
    if (
      directiveName.toLowerCase() === "frame-ancestors" &&
      cspSourceListHasValues(directiveValue) &&
      frameAncestorsRestricts(
        Array.isArray(directiveValue) ? directiveValue : String(directiveValue).split(/\s+/)
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Apply a Helmet-equivalent baseline of secure response headers:
 * `Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options`,
 * `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`,
 * `Cross-Origin-Resource-Policy`, and `X-Content-Type-Options: nosniff`.
 *
 * Every header has a hardened default and can be overridden — pass `false`
 * to disable an individual header entirely. Headers are only set if the
 * handler did not already set them, so per-route overrides win.
 *
 * @example
 * ```ts
 * import { secureHeaders } from "@daloyjs/core";
 *
 * app.use(secureHeaders({
 *   contentSecurityPolicy: "default-src 'self'; img-src 'self' data:",
 *   hsts: { maxAgeSeconds: 31536000, includeSubDomains: true, preload: true },
 * }));
 * ```
 *
 * @param opts - Per-header overrides. Pass `false` to disable a header.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.1.0
 */
/**
 * Marker stamped on the `Hooks` object returned by {@link secureHeaders} so
 * the framework can detect that a developer has installed their own
 * `secureHeaders()` and remove the auto-installed default instance to avoid
 * shadowing the user's overrides. Exported so wrapper helpers can stamp
 * their own returned hooks (`(hooks as any)[SECURE_HEADERS_MARKER] = true`)
 * and get the same replace-not-stack behavior.
 *
 * @since 0.16.0
 */
export const SECURE_HEADERS_MARKER: unique symbol = Symbol.for("daloyjs.middleware.secureHeaders");

/**
 * Apply a Helmet-equivalent baseline of secure response headers (see
 * {@link SecureHeadersOptions} for the full list). Pass `false` for any
 * field to disable that header; handler-set headers always win.
 *
 * @param opts - Per-header overrides. Pass `false` to disable a header.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`, stamped with
 * {@link SECURE_HEADERS_MARKER}.
 * @throws {Error} When `frameOptions: false` is combined with a CSP that has
 * no `frame-ancestors` directive (would disable every clickjacking defense).
 * @since 0.1.0
 */
export function secureHeaders(opts: SecureHeadersOptions = {}): Hooks {
  const headers: Record<string, string> = {};
  let cspOpt = opts.contentSecurityPolicy ?? "default-src 'self'; frame-ancestors 'none'";
  // Refuse to construct when the developer disabled BOTH framing
  // defenses simultaneously (no X-Frame-Options AND no frame-ancestors
  // directive in CSP). A response with neither defense can be embedded in
  // an `<iframe>` from any origin, which re-opens the clickjacking surface
  // the helper is meant to close. The dual-knob "I disabled both" case is
  // the documented footgun this guard catches.
  const frameOptionExplicitlyDisabled = opts.frameOptions === false;
  if (frameOptionExplicitlyDisabled) {
    let cspProvidesFrameAncestors = false;
    if (typeof cspOpt === "string") {
      cspProvidesFrameAncestors = cspStringHasFrameAncestors(cspOpt);
    } else if (cspOpt !== false && typeof cspOpt === "object") {
      cspProvidesFrameAncestors = cspOptionsHaveFrameAncestors(cspOpt);
    }
    if (!cspProvidesFrameAncestors) {
      throw new Error(
        "secureHeaders(): refusing to construct with both frameOptions: false " +
        "AND no CSP frame-ancestors directive — that disables every clickjacking " +
        "defense the helper provides. Set frameOptions: 'DENY' / 'SAMEORIGIN', " +
        "or add a `frame-ancestors` directive to contentSecurityPolicy."
      );
    }
  }
  // If `reportTo` is provided at the top level but CSP is still a string,
  // promote it into a directives object so we can append `report-to <group>`.
  if (opts.reportTo && typeof cspOpt === "string") {
    const directives: Record<string, string> = {};
    for (const part of cspOpt.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const spaceIndex = trimmed.indexOf(" ");
      if (spaceIndex === -1) {
        directives[trimmed] = "";
      } else {
        directives[trimmed.slice(0, spaceIndex)] = trimmed.slice(spaceIndex + 1);
      }
    }
    cspOpt = { directives, reportTo: opts.reportTo } as CspDirectivesOptions;
  } else if (opts.reportTo && cspOpt !== false && typeof cspOpt === "object" && !cspOpt.reportTo) {
    cspOpt = { ...cspOpt, reportTo: opts.reportTo };
  }
  const cspIsDynamic = cspOpt !== false && typeof cspOpt === "object";
  if (cspOpt !== false && typeof cspOpt === "string") {
    headers["content-security-policy"] = cspOpt;
  }

  const hsts = opts.hsts ?? { maxAgeSeconds: 31536000, includeSubDomains: true };
  if (hsts !== false) {
    const hstsParts = [`max-age=${hsts.maxAgeSeconds}`];
    if (hsts.includeSubDomains) hstsParts.push("includeSubDomains");
    if (hsts.preload) hstsParts.push("preload");
    headers["strict-transport-security"] = hstsParts.join("; ");
  }

  const frame = opts.frameOptions ?? "DENY";
  if (frame !== false) headers["x-frame-options"] = frame;

  const ref = opts.referrerPolicy ?? "no-referrer";
  if (ref !== false) headers["referrer-policy"] = ref;

  const perm =
    opts.permissionsPolicy ?? "camera=(), microphone=(), geolocation=(), clipboard-write=()";
  if (perm !== false) headers["permissions-policy"] = perm;

  const coop = opts.crossOriginOpenerPolicy ?? "same-origin";
  if (coop !== false) headers["cross-origin-opener-policy"] = coop;

  const corp = opts.crossOriginResourcePolicy ?? "same-origin";
  if (corp !== false) headers["cross-origin-resource-policy"] = corp;

  // COEP is opt-in: `require-corp` would block any cross-origin embed that
  // has not opted in via CORP / CORS, which is too aggressive as a default.
  const coep = opts.crossOriginEmbedderPolicy;
  if (coep) headers["cross-origin-embedder-policy"] = coep;

  if (opts.noSniff !== false) headers["x-content-type-options"] = "nosniff";
  if (opts.xssProtection ?? false) headers["x-xss-protection"] = "0"; // modern guidance

  // Reporting API endpoints.
  if (opts.reportingEndpoints) {
    const entries = Object.entries(opts.reportingEndpoints);
    if (entries.length > 0) {
      // Modern: structured header field — quoted URL per group.
      headers["reporting-endpoints"] = entries
        .map(([group, url]) => `${group}="${url}"`)
        .join(", ");
      // Legacy: Report-To JSON for older Chromium versions.
      headers["report-to"] = entries
        .map(([group, url]) =>
          JSON.stringify({
            group,
            max_age: 10886400,
            endpoints: [{ url }],
          })
        )
        .join(", ");
    }
  }

  const headerEntries = Object.entries(headers);
  // Lowercased name set for the common-path fast apply below.
  const headerKeySet = headerEntries.length > 0 ? new Set(headerEntries.map(([k]) => k)) : null;
  const hooks: Hooks = {};
  if (cspIsDynamic) {
    hooks.beforeHandle = (ctx) => {
      if ((cspOpt as CspDirectivesOptions).nonce) {
        (ctx.state as Record<string, unknown>)[CSP_NONCE_STATE] = generateCspNonce();
      }
    };
    hooks.onSend = (res, ctx) => {
      if (!res.headers.has("content-security-policy")) {
        const nonce = ctx
          ? ((ctx.state as Record<string, unknown>)[CSP_NONCE_STATE] as string | undefined)
          : undefined;
        const header = buildCspHeader(cspOpt as CspDirectivesOptions, nonce);
        if (header) res.headers.set("content-security-policy", header);
      }
      return undefined;
    };
  }
  if (headerEntries.length > 0 && headerKeySet !== null) {
    // Apply baseline security headers without overwriting values the handler
    // (or an earlier hook) already set. Two paths, same accept/reject
    // semantics:
    //
    //  1. Fast path (common): response carries none of our keys (typical
    //     after serializeResult: content-type + content-length +
    //     x-request-id only). One cheap forEach over the small response
    //     header map, then unconditional set of each default — avoids N
    //     `has()` probes that miss on every request.
    //  2. Careful path: at least one of our keys is already present; fall
    //     back to set-if-absent so user-supplied CSP / frame-options / etc.
    //     still win.
    hooks.onResponse = (res) => {
      let conflict = false;
      // `for...of` over Headers.entries() is faster than the callback-based
      // forEach and lets us break the instant we find a conflicting header.
      // WHATWG Headers yields lowercased names, matching headerKeySet.
      for (const [name] of res.headers) {
        if (headerKeySet.has(name)) {
          conflict = true;
          break;
        }
      }
      if (!conflict) {
        for (const [k, v] of headerEntries) res.headers.set(k, v);
      } else {
        for (const [k, v] of headerEntries) {
          if (!res.headers.has(k)) res.headers.set(k, v);
        }
      }
    };
  }
  (hooks as Record<PropertyKey, unknown>)[SECURE_HEADERS_MARKER] = true;
  return hooks;
}

// ---------- Fetch Metadata Resource Isolation Policy (XS-Leaks defense) ----------

/** Options for {@link fetchMetadata}. */
export interface FetchMetadataOptions {
  /**
   * `Sec-Fetch-Dest` values that are always allowed even from cross-site
   * contexts. Defaults to the destinations a browser uses for top-level
   * navigation and embeds you typically *want* to be cross-site loadable
   * (`document`, `embed`, `object`, `audio`, `video`, `font`, `style`,
   * `image`). Override to tighten (e.g. `["document"]`) or extend.
   */
  allowedDestinations?: readonly string[];
  /**
   * Request methods that are always allowed when `Sec-Fetch-Mode` is
   * `navigate` (so users can submit forms cross-site to your endpoints
   * when you want that). Defaults to `["GET", "HEAD"]` — state-changing
   * top-level navigations are still rejected, matching the
   * Resource Isolation Policy from
   * https://xsleaks.dev/docs/defenses/isolation-policies/resource-isolation/.
   */
  allowedNavigationMethods?: readonly string[];
  /**
   * Origins permitted as cross-site callers (full origin strings like
   * `https://trusted.example`). Compared against the request `Origin`
   * header. Empty by default.
   */
  allowedOrigins?: readonly string[];
  /**
   * Custom predicate run before any built-in check. Return `true` to allow
   * the request unconditionally (e.g. for a public CDN-style endpoint).
   */
  allow?: (req: Request) => boolean;
}

const FETCH_METADATA_DEFAULT_DESTS = Object.freeze([
  // Embed-only destinations that browsers use for legitimate cross-site
  // resource loads (`<img>`, `<audio>`, `<video>`, `<link rel=stylesheet>`,
  // `<embed>`, `<object>`, `@font-face`). `document` is intentionally
  // excluded — that destination is for top-level navigation, which is
  // handled separately via `Sec-Fetch-Mode: navigate` + safe method.
  "embed",
  "object",
  "audio",
  "video",
  "font",
  "style",
  "image",
]);

const FETCH_METADATA_DEFAULT_NAV_METHODS = Object.freeze(["GET", "HEAD"]);

/**
 * Resource Isolation Policy middleware that uses the browser-set
 * `Sec-Fetch-Site` / `Sec-Fetch-Mode` / `Sec-Fetch-Dest` request headers
 * to reject cross-site requests that have no legitimate reason to reach
 * your origin. This is the modern, tokenless defense against the
 * XS-Leaks class of attacks documented at https://xsleaks.dev/ and
 * complements {@link secureHeaders} (which sets COOP / CORP / CSP
 * response-side) and {@link csrf} (which protects state-changing
 * endpoints from forged submissions).
 *
 * Default policy (matches https://web.dev/articles/fetch-metadata):
 *  - Allow when `Sec-Fetch-Site` is missing (non-browser client / legacy
 *    browser — covered by other defenses) or one of `same-origin`,
 *    `same-site`, `none`.
 *  - Allow cross-site top-level navigations (`Sec-Fetch-Mode: navigate`)
 *    using a safe method (`GET` / `HEAD`).
 *  - Allow cross-site requests whose `Sec-Fetch-Dest` is in a small
 *    allowlist of embed-friendly destinations.
 *  - Reject everything else with `403 problem+json`.
 *
 * Browsers send `Sec-Fetch-*` since Chrome 76 / Firefox 90 / Safari 16.4,
 * so for modern user agents this guard blocks the typical XS-Leak
 * vectors (`<img>`, `<script>`, `<iframe>`, `fetch` no-cors, ...).
 *
 * @example
 * ```ts
 * import { fetchMetadata } from "@daloyjs/core";
 * app.use(fetchMetadata());
 * ```
 *
 * @param opts - Policy overrides.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.37.0
 */
export function fetchMetadata(opts: FetchMetadataOptions = {}): Hooks {
  const allowedDests = new Set(opts.allowedDestinations ?? FETCH_METADATA_DEFAULT_DESTS);
  const allowedNavMethods = new Set(
    (opts.allowedNavigationMethods ?? FETCH_METADATA_DEFAULT_NAV_METHODS).map((m) =>
      m.toUpperCase()
    )
  );
  const allowedOrigins = new Set(opts.allowedOrigins ?? []);
  const customAllow = opts.allow;
  return {
    beforeHandle(ctx) {
      const req = ctx.request;
      if (customAllow && customAllow(req)) return;
      const site = req.headers.get("sec-fetch-site");
      // Browser did not send Sec-Fetch-* (legacy UA, server-to-server,
      // curl, ...). Other layers (CORS, CSRF, auth) cover those callers.
      if (!site) return;
      if (site === "same-origin" || site === "same-site" || site === "none") return;
      // Cross-site from here on (`cross-site` or any future value).
      const origin = req.headers.get("origin");
      if (origin && allowedOrigins.has(origin)) return;
      const mode = req.headers.get("sec-fetch-mode");
      const method = req.method.toUpperCase();
      if (mode === "navigate" && allowedNavMethods.has(method)) return;
      const dest = req.headers.get("sec-fetch-dest");
      if (dest && allowedDests.has(dest)) return;
      throw new ForbiddenError(
        "Cross-site request rejected by fetch-metadata Resource Isolation Policy."
      );
    },
  };
}

// `cors()` default `allowMethods` narrowed to the read-only set.
// State-changing methods (PUT / PATCH / DELETE) require explicit opt-in.
// POST stays because it remains a non-CORS-preflighted "simple method" with
// form-submittable content types (already covered by CSRF). OPTIONS is the
// preflight method itself and is always accepted, no need to advertise it.
const DEFAULT_CORS_METHODS = ["GET", "HEAD", "POST"];
const DEFAULT_CORS_ALLOWED_HEADERS = ["content-type", "authorization"];

/**
 * Append `token` to an existing `Vary` header (or create one) without
 * clobbering values written by other middleware (e.g. `Vary:
 * Accept-Encoding` from `compression()`). `Vary: *` short-circuits to a
 * no-op because the spec treats `*` as "varies on everything".
 *
 * @internal
 */
function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", token);
    return;
  }
  const lowerToken = token.toLowerCase();
  for (const raw of existing.split(",")) {
    const trimmed = raw.trim();
    if (trimmed === "*") return;
    if (trimmed.toLowerCase() === lowerToken) return;
  }
  headers.set("vary", `${existing}, ${token}`);
}

/**
 * Marker stamped on the `Hooks` object returned by {@link cors} so the
 * framework can detect that a CORS policy has been installed. Used by the
 * Secure-defaults cross-origin guard: if `App` is constructed with
 * `secureDefaults: true` (the 0.16+ default) and no route hook chain carries
 * a CORS policy that allows the request origin, state-changing requests with
 * a cross-origin `Origin` header are rejected with `403`. Exported so
 * third-party CORS helpers can opt out of the guard by stamping their own
 * returned hooks (`(hooks as any)[CORS_HOOK_MARKER] = true`); stamp
 * {@link CORS_ORIGIN_ALLOW_MARKER} as well when the helper has a real
 * allowlist predicate.
 *
 * @since 0.16.0
 */
export const CORS_HOOK_MARKER: unique symbol = Symbol.for("daloyjs.middleware.cors");

/**
 * Marker stamped on the `Hooks` object returned by {@link cors} with the
 * origin predicate used by the cross-origin guard. Third-party CORS
 * wrappers can stamp the same function so Daloy can reject state-changing
 * requests whose `Origin` header is outside the registered allowlist.
 *
 * @since 0.16.0
 */
export const CORS_ORIGIN_ALLOW_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.cors.originAllow"
);

/**
 * Marker stamped on the `Hooks` object returned by {@link cors} when the
 * configured `origin` permits the wildcard `"*"`, or (since 1.20.0) is a
 * predicate that accepts any origin. Used by the
 * boot-time refuse-to-boot guard: a wildcard CORS origin in production is
 * almost always a misconfiguration, so `App` constructed with
 * `secureDefaults: true` (the 0.16+ default) and resolved to
 * `production` throws at `app.use(cors({ origin: "*" }))` time rather than
 * silently exposing every state-changing endpoint cross-origin.
 *
 * @since 0.17.0
 */
export const CORS_WILDCARD_ORIGIN_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.cors.wildcardOrigin"
);

/**
 * Marker stamped on the `Hooks` object returned by {@link csrf}. Used by
 * the boot-time refuse-to-boot guard: when `session()` is registered
 * on a `secureDefaults: true` App that also exposes any state-changing
 * route, the framework requires a matching `csrf()` hook somewhere in the
 * hook chain so an attacker cannot forge a cross-site request that mutates
 * the authenticated session. Third-party CSRF helpers can opt into the
 * guard by stamping the same marker on their returned hooks.
 *
 * @since 0.17.0
 */
export const CSRF_HOOK_MARKER: unique symbol = Symbol.for("daloyjs.middleware.csrf");

/**
 * Marker stamped on a {@link Hooks} bundle that authenticates the request —
 * i.e. rejects callers without valid credentials. Built-in auth middlewares
 * (`bearerAuth`, `basicAuth`, `jwk`, `httpSignatureAuth`, `clientCertAuth`)
 * stamp it so the framework's route-auth boot guard can confirm that any route
 * declaring an `auth:` requirement is actually enforced by a hook rather than
 * being silently public (a `security` entry in the OpenAPI doc with no runtime
 * check). Wrap a custom authentication hook with {@link markAuthHook} to opt it
 * into the same guard.
 *
 * @since 1.0.0
 */
export const AUTH_HOOK_MARKER: unique symbol = Symbol.for("daloyjs.auth.hook");

/**
 * Internal list of request-budget hooks that must run when a later `preBody`
 * guard rejects. This preserves registration order for `rateLimit()` before
 * authentication without moving body-aware middleware ahead of validation.
 *
 * @internal
 */
export const EARLY_REJECTION_HOOK_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.earlyRejectionHooks"
);

/**
 * Marks a composed `preBody` function (from {@link _mergePreBodyWithEarlyRejections})
 * as already wiring its own layers' {@link EARLY_REJECTION_HOOK_MARKER} callbacks,
 * so an outer composition only adds those callbacks to its pending list after the
 * inner `preBody` succeeds.
 * @internal
 */
export const PRE_BODY_HANDLES_OWN_EARLY_REJECTIONS: unique symbol = Symbol.for(
  "daloyjs.middleware.preBodyHandlesOwnEarlyRejections"
);

/**
 * `ctx.state` key holding the set of {@link EARLY_REJECTION_HOOK_MARKER}
 * callbacks already charged for this request. A wrapper that replaces a
 * composed `preBody` (`markAuthHook()`, a user spread) loses the
 * {@link PRE_BODY_HANDLES_OWN_EARLY_REJECTIONS} function marker, so an outer
 * composition would otherwise bill the same `rateLimit()` / `loginThrottle()`
 * budget a second time for one rejected request. Allocated only on the
 * rejection path.
 * @internal
 */
const EARLY_REJECTIONS_CHARGED: unique symbol = Symbol.for(
  "daloyjs.middleware.earlyRejectionsCharged"
);

/**
 * Marks a `beforeHandle` hook (such as default-phase {@link requireScopes}) as
 * safe to run during `preBody` when composed inside {@link some} alongside
 * `preBody` authentication branches.
 * @internal
 */
export const PRE_BODY_SAFE_HOOK_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.preBodySafeHook"
);

/**
 * Marks a conditional `beforeHandle` gate ({@link some} or {@link except}
 * wrapping {@link requireScopes}) so {@link _orderBeforeHandleForReplay}
 * runs it ahead of `responseCache()` / `idempotency()`.
 * @internal
 */
export const CONDITIONAL_SCOPES_BEFORE_REPLAY_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.conditionalScopesBeforeReplay"
);

/**
 * Internal list of deferred `preBody` hooks (such as `requestDecompression()`)
 * that must run only after all perimeter and authentication `preBody` hooks
 * in the chain have succeeded, so an unauthenticated, banned, or rate-limited
 * request never triggers body reads or decompression.
 *
 * @internal
 */
export const DEFERRED_PRE_BODY_HOOK_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.deferredPreBodyHooks"
);

/**
 * Marks a `Hooks` bundle whose `preBody` function consists solely of its
 * {@link DEFERRED_PRE_BODY_HOOK_MARKER} entries, so `_mergePreBodyWithEarlyRejections`
 * can defer it behind later perimeter `preBody` layers.
 *
 * @internal
 */
export const DEFERRED_PRE_BODY_ONLY_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.deferredPreBodyOnly"
);

type EarlyRejectionHook = (ctx: PreBodyContext<any>) => void | Response | Promise<void | Response>;

/**
 * Compose `preBody` hooks while honoring request-budget hooks registered
 * before the guard that rejects, and deferring body-inflating `preBody` hooks
 * until after all perimeter/authentication `preBody` hooks pass.
 *
 * @param layers - Hook layers in registration order.
 * @param includeDeferred - When `false`, only non-deferred `preBody` hooks are
 *   composed (used by `every()` so outer composition still defers).
 * @returns A composed `preBody` hook, or `undefined` when no layer has one.
 * @internal
 */
export function _mergePreBodyWithEarlyRejections(
  layers: Hooks[],
  includeDeferred = true
): NonNullable<Hooks["preBody"]> | undefined {
  const hasNormal = layers.some(
    (hooks) =>
      hooks.preBody !== undefined &&
      (hooks as Record<PropertyKey, unknown>)[DEFERRED_PRE_BODY_ONLY_MARKER] !== true
  );
  // Layers are fixed once composed, so collect the deferred hooks here rather
  // than rescanning and allocating on every request.
  const deferred: NonNullable<Hooks["preBody"]>[] = [];
  if (includeDeferred) {
    for (const hooks of layers) {
      const defList = (hooks as Record<PropertyKey, unknown>)[DEFERRED_PRE_BODY_HOOK_MARKER];
      if (!Array.isArray(defList)) continue;
      for (const candidate of defList) {
        if (typeof candidate === "function") {
          deferred.push(candidate as NonNullable<Hooks["preBody"]>);
        }
      }
    }
  }
  if (!hasNormal && deferred.length === 0) return undefined;
  // Per-layer plan, computed once: the early-rejection hooks a layer carries,
  // whether its preBody runs at this level, and whether that preBody is itself
  // a composition that bills its own layers' budgets when it rejects (then its
  // hooks join this level's pending list only after it has passed, so a later
  // rejection here still charges them exactly once).
  interface PreBodyStep {
    readonly preBody: NonNullable<Hooks["preBody"]> | undefined;
    readonly early: readonly EarlyRejectionHook[];
    readonly handlesOwnEarly: boolean;
  }
  const steps: PreBodyStep[] = [];
  for (const hooks of layers) {
    const record = hooks as Record<PropertyKey, unknown>;
    const early: EarlyRejectionHook[] = [];
    const list = record[EARLY_REJECTION_HOOK_MARKER];
    if (Array.isArray(list)) {
      for (const candidate of list) {
        if (typeof candidate === "function") early.push(candidate as EarlyRejectionHook);
      }
    }
    const preBody =
      hooks.preBody === undefined || record[DEFERRED_PRE_BODY_ONLY_MARKER] === true
        ? undefined
        : hooks.preBody;
    const handlesOwnEarly =
      preBody !== undefined &&
      (preBody as unknown as Record<PropertyKey, unknown>)[
        PRE_BODY_HANDLES_OWN_EARLY_REJECTIONS
      ] === true;
    if (preBody === undefined && early.length === 0) continue;
    steps.push({ preBody, early, handlesOwnEarly });
  }
  // Charge each pending budget at most once per request, however the
  // compositions nest (see EARLY_REJECTIONS_CHARGED). A budget that is
  // exhausted throws (429) or returns a Response, which replaces the original
  // rejection.
  const chargePending = async (
    ctx: PreBodyContext<any>,
    pending: readonly EarlyRejectionHook[]
  ): Promise<Response | undefined> => {
    if (pending.length === 0) return undefined;
    const state = ctx.state as Record<PropertyKey, unknown>;
    let charged = state[EARLY_REJECTIONS_CHARGED] as Set<EarlyRejectionHook> | undefined;
    if (!(charged instanceof Set)) {
      charged = new Set();
      state[EARLY_REJECTIONS_CHARGED] = charged;
    }
    let replaced: Response | undefined;
    for (const hook of pending) {
      if (charged.has(hook)) continue;
      charged.add(hook);
      const replacement = await hook(ctx);
      if (replacement instanceof Response) replaced = replacement;
    }
    return replaced;
  };
  const composed: NonNullable<Hooks["preBody"]> = async (ctx) => {
    const pending: EarlyRejectionHook[] = [];
    for (const step of steps) {
      if (step.preBody === undefined) {
        for (const hook of step.early) pending.push(hook);
        continue;
      }
      if (!step.handlesOwnEarly) {
        for (const hook of step.early) pending.push(hook);
      }
      let result: Awaited<ReturnType<NonNullable<Hooks["preBody"]>>>;
      try {
        result = await step.preBody(ctx);
      } catch (err) {
        // A guard that *throws* (bearerAuth's 403, a markAuthHook's 401) is a
        // failed attempt too: charge the pending request budgets so a limiter
        // registered first still counts it. Otherwise the original error is
        // rethrown unchanged.
        const replaced = await chargePending(ctx, pending);
        if (replaced !== undefined) return replaced;
        throw err;
      }
      if (!(result instanceof Response)) {
        // Anything else that is not "nothing" looks like a rejection but is
        // not one (`return { status: 401 }`); refuse it instead of passing.
        if (result !== undefined && result !== null) {
          throw new InternalError(
            "A preBody hook returned a value that is not a Response. To reject a request, throw a typed " +
              "error (for example UnauthorizedError) or return a Response.",
          );
        }
        if (step.handlesOwnEarly) {
          for (const hook of step.early) pending.push(hook);
        }
        continue;
      }
      const replaced = await chargePending(ctx, pending);
      return replaced ?? result;
    }
    for (const fn of deferred) {
      const result = await fn(ctx);
      if (result instanceof Response) return result;
    }
    return undefined;
  };
  (composed as unknown as Record<PropertyKey, unknown>)[
    PRE_BODY_HANDLES_OWN_EARLY_REJECTIONS
  ] = true;
  return composed;
}

// Same global-registry keys `responseCache()` and `idempotency()` stamp. Kept
// as `Symbol.for` here (not imported) to avoid an import cycle.
const REPLAY_RESPONSE_CACHE_MARKER = Symbol.for("daloyjs.response-cache.hook");
const REPLAY_IDEMPOTENCY_MARKER = Symbol.for("daloyjs.idempotency.hook");

/**
 * Original `beforeHandle` layers of a transparent all-of composition
 * (`every()`), keyed on the bundle under {@link COMBINED_BEFORE_HANDLE_LAYERS}.
 * Registration ordering expands these layers so an inner replay cannot hide
 * a later authentication gate.
 *
 * `beforeHandle` is the merged function `every()` installed. The expansion
 * only applies while the bundle still carries that exact function: a wrapper
 * that replaces it (`markAuthHook()` recording the auth pass, `except()`,
 * `some()`, a user spread) makes the bundle opaque again, so the wrapper's
 * own `beforeHandle` runs and its markers decide the ordering.
 * @internal
 */
export interface CombinedBeforeHandleLayers {
  beforeHandle: NonNullable<Hooks["beforeHandle"]>;
  layers: readonly Hooks[];
}

/**
 * Symbol under which `every()` records its {@link CombinedBeforeHandleLayers}.
 * @internal
 */
export const COMBINED_BEFORE_HANDLE_LAYERS: unique symbol = Symbol.for("daloyjs.before-handle.layers");

/**
 * Order `beforeHandle` hooks so a stored-response replay (`responseCache()`,
 * `idempotency()`) can never answer before a later `beforeHandle`
 * authentication hook (one stamped with {@link AUTH_HOOK_MARKER}, e.g. via
 * {@link markAuthHook} or {@link some}) has run.
 *
 * Only the span from the first replay hook to the last auth hook after it is
 * reordered: transparent all-of bundles (see {@link CombinedBeforeHandleLayers})
 * are expanded, non-replay hooks run first, then opaque auth-and-replay
 * bundles, then replay-only hooks. Each partition preserves registration
 * order. Hooks outside that span keep their position, so the common case
 * (auth registered before the cache) is untouched.
 *
 * @param layers - Hook layers in registration order.
 * @returns The `beforeHandle` functions in execution order.
 * @internal
 */
export function _orderBeforeHandleForReplay(
  layers: Hooks[]
): NonNullable<Hooks["beforeHandle"]>[] {
  return _replayOrderedBundles(layers).map((hooks) => hooks.beforeHandle!);
}

/**
 * The bundles whose `beforeHandle` runs, in execution order (see
 * {@link _orderBeforeHandleForReplay} for the ordering rule). Transparent
 * `every()` bundles are expanded into their layers; an opaque bundle is one
 * entry. The boot guards use this, not registration order, to decide whether
 * a stored-response replay runs ahead of a tenancy or request-budget layer:
 * the reordering can move an opaque auth-and-replay bundle in front of an
 * earlier bundle, and a guard that judged the written order would miss it.
 *
 * @param layers - Hook layers in registration order.
 * @returns Each bundle that contributes a `beforeHandle`, in execution order.
 * @internal
 */
export function _replayOrderedBundles(layers: Hooks[]): Hooks[] {
  const units: Hooks[] = [];
  const replay: boolean[] = [];
  const auth: boolean[] = [];
  const collect = (hooks: Hooks): void => {
    if (typeof hooks.beforeHandle !== "function") return;
    const record = hooks as Record<PropertyKey, unknown>;
    const combined = record[COMBINED_BEFORE_HANDLE_LAYERS] as
      | CombinedBeforeHandleLayers
      | undefined;
    // Expand only while the bundle still runs the merged function every()
    // installed; a wrapper that replaced it must stay opaque.
    if (
      combined !== undefined &&
      combined !== null &&
      combined.beforeHandle === hooks.beforeHandle &&
      Array.isArray(combined.layers)
    ) {
      for (const layer of combined.layers) collect(layer);
      return;
    }
    units.push(hooks);
    replay.push(
      record[REPLAY_RESPONSE_CACHE_MARKER] === true || record[REPLAY_IDEMPOTENCY_MARKER] === true
    );
    auth.push(
      record[AUTH_HOOK_MARKER] === true ||
        (hooks.beforeHandle as unknown as Record<PropertyKey, unknown>)[
          CONDITIONAL_SCOPES_BEFORE_REPLAY_MARKER
        ] === true
    );
  };
  for (const hooks of layers) collect(hooks);
  const firstReplay = replay.indexOf(true);
  if (firstReplay === -1) return units;
  const lastAuth = auth.lastIndexOf(true);
  if (lastAuth <= firstReplay) return units;
  const span = units.slice(firstReplay, lastAuth + 1);
  const spanReplay = replay.slice(firstReplay, lastAuth + 1);
  const spanAuth = auth.slice(firstReplay, lastAuth + 1);
  return [
    ...units.slice(0, firstReplay),
    ...span.filter((_, i) => !spanReplay[i]),
    ...span.filter((_, i) => spanReplay[i] && spanAuth[i]),
    ...span.filter((_, i) => spanReplay[i] && !spanAuth[i]),
    ...units.slice(lastAuth + 1),
  ];
}

/**
 * Mark a custom {@link Hooks} bundle as performing request authentication.
 *
 * Use this when you authenticate with your own hook (not one of the built-in
 * auth middlewares) but still declare `auth:` on the protected routes: it
 * stamps {@link AUTH_HOOK_MARKER} so the production route-auth boot guard treats
 * those routes as enforced. It is also the correct escape hatch when
 * authentication is performed by an upstream gateway/mesh and the in-app hook
 * is intentionally a pass-through.
 *
 * Marking also wraps the bundle's `preBody` / `beforeHandle` so that, when it
 * runs and lets a request through, it records that on the request. A route
 * that requires auth refuses (in production) when no marked hook recorded a
 * pass, so mark only hooks that really authenticate the caller.
 *
 * @param hooks - The hook bundle to mark (mutated in place and returned).
 * @returns The same `hooks` object, now stamped as an auth hook.
 *
 * @example
 * ```ts
 * app.use(markAuthHook({
 *   async preBody(ctx) {
 *     if (!(await myVerify(ctx.request))) throw new UnauthorizedError();
 *   },
 * }));
 * ```
 *
 * @since 1.0.0
 */
export function markAuthHook(hooks: Hooks): Hooks {
  return stampAuthHook(hooks);
}

/**
 * Predicate stamped on a CORS `Hooks` object that returns `true` for allowed
 * origins. The cross-origin write guard also passes the request (since
 * 1.20.0), so a path-scoped policy, such as a `cors()` wrapped in `except()`,
 * can decline on the paths it does not cover. Predicates that ignore the
 * second argument keep working.
 */
export type CorsOriginAllow = (origin: string, request?: Request) => boolean;

/** Options for {@link cors}. */
export interface CorsOptions {
  /**
   * Allowed cross-origin caller(s): a single origin string, an array of
   * origins, or a predicate. `"*"` is rejected with `credentials: true`
   * and refused at boot on production `secureDefaults` apps. Since 1.20.0 a
   * predicate that accepts any origin (probed with a canary origin no real
   * allowlist contains, such as `() => true`) counts as `"*"` and is refused
   * at boot the same way; the escape hatch is the same as for `"*"`
   * (`app({ secureDefaults: false, acknowledgeInsecureDefaults: true })`).
   */
  origin: string | string[] | ((origin: string) => boolean);
  /**
   * Verbs advertised on preflight (`Access-Control-Allow-Methods`).
   * Defaults to `["GET", "HEAD", "POST"]`. `"*"` is rejected.
   */
  methods?: string[];
  /**
   * Request headers advertised on preflight (`Access-Control-Allow-Headers`).
   * Defaults to `["content-type", "authorization"]`.
   */
  allowedHeaders?: string[];
  /** Response headers exposed to browser JS (`Access-Control-Expose-Headers`). None by default. */
  exposedHeaders?: string[];
  /**
   * Emit `Access-Control-Allow-Credentials: true`. Defaults to `false`.
   * Cannot be combined with a wildcard `origin`.
   */
  credentials?: boolean;
  /** Preflight cache lifetime in seconds (`Access-Control-Max-Age`). Defaults to `600`. */
  maxAgeSeconds?: number;
}

/**
 * Cross-Origin Resource Sharing (CORS) middleware. Handles both preflight
 * (`OPTIONS`) and actual requests, attaching the correct
 * `Access-Control-*` headers and `Vary: Origin`.
 *
 * `origin` may be a single allowed origin, an array, or a predicate. When
 * `credentials: true`, the framework rejects the dangerous combination of a
 * wildcard origin + credentials at construction time — browsers always
 * forbid that combination silently in production.
 *
 * @example
 * ```ts
 * import { cors } from "@daloyjs/core";
 *
 * app.use(cors({
 *   origin: ["https://app.example.com", "https://admin.example.com"],
 *   credentials: true,
 *   exposedHeaders: ["x-request-id"],
 * }));
 * ```
 *
 * The policy is applied to every response the route produces, including ones
 * that end the request before `cors()`'s own `beforeHandle` runs (an auth
 * `401`/`403` from a `preBody` hook, a `413`/`415`/`422` body error), so a
 * browser can read them; registration order relative to auth does not matter.
 *
 * @param opts - CORS configuration.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @throws {Error} When `credentials: true` is combined with `origin: "*"`, with
 *   `"null"`, or with a predicate that accepts any origin (probed with a canary).
 * @since 0.1.0
 */
/**
 * Hook-bundle key under which `cors()` exposes its response-header decorator.
 * The App applies it before `preBody` so early rejections carry CORS headers.
 * @internal
 */
export const CORS_RESPONSE_DECORATOR = Symbol.for("daloyjs.cors.decorate");

/** Origin no real allowlist accepts; probed to detect allow-everything CORS predicates. */
const CORS_CANARY_ORIGIN = "https://daloy-cors-canary.invalid";

export function cors(opts: CorsOptions): Hooks {
  // A predicate that accepts an origin no real allowlist contains (the canary)
  // allows every site, exactly like "*": probe it once here so the production
  // wildcard refusal and the credentials refusal below both see it.
  let predicateAllowsAny = false;
  if (typeof opts.origin === "function") {
    try {
      predicateAllowsAny = !!opts.origin(CORS_CANARY_ORIGIN);
    } catch {
      // A predicate that throws on an unexpected origin is not permissive.
    }
  }
  // Reject the classic CORS footgun up front. Browsers will refuse to attach
  // credentials to a wildcard origin (the spec literally forbids
  // `Access-Control-Allow-Origin: *` together with
  // `Access-Control-Allow-Credentials: true`), so silently configuring it
  // produces broken-but-not-obviously-broken behavior in production. Fail
  // closed at construction time instead.
  if (opts.credentials) {
    const includesWildcard =
      opts.origin === "*" || (Array.isArray(opts.origin) && opts.origin.includes("*"));
    if (includesWildcard) {
      throw new Error(
        'cors(): origin: "*" cannot be combined with credentials: true. ' +
        "Pass an explicit origin string, an array of allowed origins, or a predicate function instead."
      );
    }
    // The same footgun without the literal "*": a predicate that returns true
    // for everything (or a regex loose enough) reflects any site's Origin with
    // credentials, letting every website read responses with the user's
    // cookies. "null" is the opaque origin of sandboxed iframes, data: URLs and
    // local files, which any attacker page can produce. Probe both.
    const allowsNull =
      opts.origin === "null" || (Array.isArray(opts.origin) && opts.origin.includes("null"));
    let predicateAllowsNull = false;
    if (typeof opts.origin === "function") {
      try {
        predicateAllowsNull = !!opts.origin("null");
      } catch {
        // A predicate that throws on an unexpected origin is not permissive.
      }
    }
    const allowsAny = predicateAllowsAny || predicateAllowsNull;
    if (allowsNull || allowsAny) {
      throw new Error(
        `cors(): credentials: true with an origin policy that allows ${allowsNull ? '"null"' : "any origin"} ` +
        `would let every website read responses with the user's cookies. ` +
        `The policy accepted ${allowsNull ? 'the opaque origin "null"' : `the test origin ${CORS_CANARY_ORIGIN}`}. ` +
        "List the exact origins you trust (or a predicate that checks them exactly)."
      );
    }
  }
  // Refuse wildcard `methods` at construction. CORS `allowMethods`
  // takes an explicit token list per the Fetch standard; `"*"` is a special
  // value only in the response header, never in the developer-facing API.
  // Shipping it as a configured allowlist would cross-origin-expose every
  // HTTP verb (including TRACE/CONNECT on runtimes that route them) with no
  // safe way to roll it back.
  if (opts.methods?.some((m) => m === "*" || m.trim() === "*")) {
    throw new Error(
      'cors(): methods cannot include "*". Declare each verb explicitly ' +
      '(e.g. ["GET", "HEAD", "POST"]).'
    );
  }
  const allow = (origin: string | null): string | null => {
    if (!origin) return null;
    if (typeof opts.origin === "string")
      return opts.origin === "*" || opts.origin === origin ? opts.origin : null;
    if (Array.isArray(opts.origin)) return opts.origin.includes(origin) ? origin : null;
    return opts.origin(origin) ? origin : null;
  };
  const methods = (opts.methods ?? DEFAULT_CORS_METHODS).join(", ");
  const allowedHeaders = (opts.allowedHeaders ?? DEFAULT_CORS_ALLOWED_HEADERS).join(", ");
  const exposed = opts.exposedHeaders?.join(", ");
  const maxAge = String(opts.maxAgeSeconds ?? 600);

  // The response headers for an actual (non-preflight) request. Also handed
  // to the App, which applies it before any `preBody` hook so responses that
  // end the request early (an auth 401/403, a 413/415/422 body error) carry
  // the policy too; otherwise the browser hides them as a "CORS error" and the
  // client cannot react to the real status (e.g. refresh an expired token).
  const decorate = (request: Request, headers: Headers): void => {
    const origin = request.headers.get("origin");
    if (origin === null) return;
    // Always advertise that the response depends on `Origin` when the
    // request carried one, even if we decided not to allow it. Otherwise
    // an HTTP cache (CDN, reverse proxy) that fronts the API can serve a
    // response generated for an allowed origin to a different,
    // disallowed origin — the classic CORS cache-poisoning footgun
    // called out in Aikido's "CORS Security: Beyond Basic Configuration"
    // (section 6: Vary: Origin on cached preflight responses).
    appendVary(headers, "Origin");
    const allowed = allow(origin);
    if (allowed) {
      headers.set("access-control-allow-origin", allowed);
      if (opts.credentials) headers.set("access-control-allow-credentials", "true");
      if (exposed) headers.set("access-control-expose-headers", exposed);
    }
  };
  const hooks: Hooks = {
    beforeHandle(ctx) {
      decorate(ctx.request, ctx.set.headers);
      if (ctx.request.method === "OPTIONS") {
        const allowed = allow(ctx.request.headers.get("origin"));
        const h = new Headers();
        // Preflights are themselves cacheable by both browsers and shared
        // caches; vary on Origin and on the preflight-specific request
        // headers so a cache cannot serve one origin's preflight result
        // to another. (See `Vary` discussion in MDN's CORS guide.)
        appendVary(h, "Origin");
        appendVary(h, "Access-Control-Request-Method");
        appendVary(h, "Access-Control-Request-Headers");
        if (allowed) {
          h.set("access-control-allow-origin", allowed);
          if (opts.credentials) h.set("access-control-allow-credentials", "true");
          // Only advertise the configured method/header allowlist to
          // origins we actually trust. Echoing the policy back to a
          // disallowed origin leaks our CORS configuration to anyone who
          // can send an OPTIONS request and lets attackers map the API's
          // accepted surface area without ever being approved.
          h.set("access-control-allow-methods", methods);
          h.set("access-control-allow-headers", allowedHeaders);
          h.set("access-control-max-age", maxAge);
        }
        return new Response(null, { status: 204, headers: h });
      }
      return undefined;
    },
  };
  (hooks as Record<PropertyKey, unknown>)[CORS_HOOK_MARKER] = true;
  (hooks as Record<PropertyKey, unknown>)[CORS_RESPONSE_DECORATOR] = decorate;
  // Read by the App at registration so `daloy doctor` can audit the policies
  // that are actually installed.
  (hooks as Record<PropertyKey, unknown>)[Symbol.for("daloyjs.cors.policy")] = Object.freeze({
    credentials: opts.credentials === true,
    maxAgeSeconds: opts.maxAgeSeconds,
  });
  (hooks as Record<PropertyKey, unknown>)[CORS_ORIGIN_ALLOW_MARKER] = (origin: string) =>
    allow(origin) !== null;
  // An allow-everything predicate counts as a wildcard, so the production
  // boot refusal (and its `secureDefaults: false` escape hatch) applies to it
  // too; otherwise `origin: () => true` would silently open every
  // state-changing route to every site. A predicate that only adds the opaque
  // origin "null" is left alone, like a literal "null" entry.
  const hasWildcard =
    opts.origin === "*" ||
    (Array.isArray(opts.origin) && opts.origin.includes("*")) ||
    predicateAllowsAny;
  if (hasWildcard) {
    (hooks as Record<PropertyKey, unknown>)[CORS_WILDCARD_ORIGIN_MARKER] = true;
  }
  return hooks;
}

// ---------- Rate limit ----------

/**
 * Pluggable backend for {@link rateLimit}. Implementations must increment
 * `key`'s counter inside the current `windowMs` window and return the new
 * `{ count, resetMs }`. Built-in stores: in-memory (default) and Redis
 * (`@daloyjs/core/rate-limit-redis`).
 */
export interface RateLimitStore {
  /**
   * Record one request for `key` in the window of `windowMs` milliseconds
   * and return the updated `count` plus the window's absolute reset time
   * (`resetMs`, epoch milliseconds).
   *
   * Return a new object for each call, never a shared record you keep
   * mutating: the limiter reads the result after an `await`, and a live
   * reference would show every request processed in the same tick the final
   * count, rejecting callers that were inside the limit.
   */
  hit(key: string, windowMs: number): Promise<{ count: number; resetMs: number }>;
}

/**
 * Context accepted by rate-limit key generators. It is validated on the
 * ordinary path, but may be a pre-body context when a limiter registered
 * before authentication counts an early credential rejection.
 *
 * @since 1.0.0
 */
export type RateLimitContext = PreBodyContext<any> | BaseContext<any, any>;

/** Options for {@link rateLimit}. */
export interface RateLimitOptions {
  /** Fixed-window width in milliseconds (e.g. `60_000` for one minute). */
  windowMs: number;
  /** Maximum allowed requests per `windowMs` per key. */
  max: number;
  /**
   * Derive the bucket key from `ctx`. Default: the trusted forwarded client
   * IP when proxy trust is configured, otherwise the unspoofable TCP peer
   * (`peer:<ip>`), and one shared `"global"` bucket only when the runtime
   * exposes no peer. Never key on a raw client-supplied header. When the
   * limiter precedes `preBody` authentication, it also receives failed
   * attempts before body I/O; rely only on the raw request and state populated
   * by earlier `preBody` hooks.
   *
   * When none of `keyGenerator`, `trustProxyHeaders`, `trustedHops`, or
   * `trustedProxies` is set, the default key follows the App's `behindProxy`
   * posture (via `resolveClientIp`), so behind a proxy each client gets its
   * own bucket instead of sharing the proxy's. `behindProxy` must describe
   * your real topology: prefer `{ cidrs }` when you know the proxy addresses,
   * because `{ hops }` trusts the right-most forwarded entries from anyone who
   * can reach the app directly.
   */
  keyGenerator?: (ctx: RateLimitContext) => string;
  /**
   * IPv6 prefix length the default IP-based key groups on (`1`-`128`).
   * Default `64`: one subscriber normally holds a whole /64, so keying on the
   * full address would give an attacker a fresh bucket per address. IPv4 and
   * IPv4-mapped addresses are always keyed on the canonical dotted address.
   * Ignored when `keyGenerator` is set.
   * @since 1.3.7
   */
  ipv6Subnet?: number;
  /** Custom backend (default: shared in-memory store). */
  store?: RateLimitStore;
  /**
   * Trust x-forwarded-for / x-real-ip when deriving the default key.
   * Off by default because those headers are client-spoofable unless your
   * reverse proxy strips and rewrites them.
   *
   * When enabled, the key is the **rightmost** `X-Forwarded-For` entry — the
   * one your immediate proxy appended — never the attacker-influenceable
   * leftmost one, so rotating spoofed left entries cannot evade the limit.
   * Behind more than one proxy hop, set {@link trustedHops} instead; to also
   * verify the peer is one of YOUR proxies (required when the origin itself
   * can be reached), set {@link trustedProxies}.
   */
  trustProxyHeaders?: boolean;
  /**
   * Declare exactly how many proxy hops sit between Daloy and the public
   * internet. Implies proxy-header trust and derives the default key that
   * many entries from the right of `X-Forwarded-For` via
   * {@link "./conn-info.js".resolveForwardedClientIp}. Must be an integer in
   * [1, 64]; validated at construction. Ignored when a custom `keyGenerator`
   * is supplied.
   */
  trustedHops?: number;
  /**
   * Declare WHICH proxies are yours: an IP/CIDR allowlist for the immediate
   * peer's address. Forwarded headers feed the bucket key only when the TCP
   * socket actually talking to the adapter matches the list — the one
   * property a remote client cannot spoof — so a direct-to-origin attacker
   * can neither evade the limit with rotating spoofed XFF nor burn another
   * identity's bucket. Implies proxy-header trust at one hop unless
   * {@link trustedHops} says otherwise; validated and compiled at
   * construction. On peer-less edge platforms verification fails closed.
   * Ignored when a custom `keyGenerator` is supplied.
   */
  trustedProxies?: readonly string[];
  /** When true, set Retry-After header on 429. Default: true. */
  retryAfter?: boolean;
  /**
   * Also emit the IETF `RateLimit` / `RateLimit-Policy` headers
   * (draft-ietf-httpapi-ratelimit-headers-08), e.g.
   * `RateLimit-Policy: "100-in-60sec"; q=100; w=60` and
   * `RateLimit: "100-in-60sec"; r=42; t=17`, where `t` is seconds until the
   * window resets. The policy name matches express-rate-limit's, so clients
   * written against it keep working. Off by default. No partition key (`pk`)
   * is sent, so the bucket key never leaves the server.
   *
   * @throws Error at construction for any value other than `"draft-8"`.
   * @since 1.9.0
   */
  standardHeaders?: "draft-8";
  /**
   * Emit the `X-RateLimit-Limit` / `X-RateLimit-Remaining` /
   * `X-RateLimit-Reset` headers. Default: `true`. Set `false` together with
   * {@link standardHeaders} to send only the IETF headers.
   *
   * @since 1.9.0
   */
  legacyHeaders?: boolean;
  /**
   * Share a single bucket across every `rateLimit()` call that declares the
   * same `groupId`. Use this to enforce one combined limit across related
   * routes (e.g. `/login`, `/login/otp`, and `/password-reset` all spend
   * from the same per-IP "auth" bucket). Without `groupId`, each
   * `rateLimit()` call gets its own independent in-memory store.
   *
   * Cooperation is only meaningful for the default in-memory store; when
   * an explicit `store` is supplied the developer is responsible for
   * keying it. The framework prepends the `groupId` to the derived key so
   * two groups never collide in a shared store either.
   *
   * @since 0.19.0
   */
  groupId?: string;
}

/**
 * Shared in-memory store registry for {@link RateLimitOptions.groupId}. Two
 * `rateLimit({ groupId: "auth" })` calls receive the same bucket map so the
 * limit is enforced across every route the same `groupId` is mounted on.
 *
 * Exposed only for tests; not part of the documented public API.
 *
 * @internal
 */
const SHARED_RATE_LIMIT_STORES = new Map<string, MemoryStore>();
const SHARED_LOGIN_THROTTLE_BUCKETS = new Map<
  string,
  Map<string, { count: number; resetMs: number }>
>();

/**
 * Test-only helper that clears the process-wide shared buckets used by
 * `rateLimit({ groupId })` and {@link loginThrottle}. Not for production use.
 * @internal
 */
export function _resetSharedRateLimitStoresForTests(): void {
  SHARED_RATE_LIMIT_STORES.clear();
  SHARED_LOGIN_THROTTLE_BUCKETS.clear();
}

/**
 * `503` for a request refused because a limiter's store failed. The original
 * error rides along as `cause`, which the app's error log includes.
 *
 * @param cause - What the store threw.
 * @returns The error to throw.
 */
function storeUnavailable(cause: unknown): ServiceUnavailableError {
  const err = new ServiceUnavailableError();
  (err as { cause?: unknown }).cause = cause;
  return err;
}

/** Bucket count below which the in-memory stores never sweep. */
const MEMORY_SWEEP_FLOOR = 10_000;

/**
 * Size at which an in-memory bucket map is next swept for expired entries.
 * Doubling the post-sweep size keeps the sweep amortised O(1) per insert: a
 * map full of live buckets is rescanned only after it has doubled, not on
 * every new key.
 */
function nextSweepSize(sizeAfterSweep: number): number {
  return Math.max(MEMORY_SWEEP_FLOOR, sizeAfterSweep * 2);
}

class MemoryStore implements RateLimitStore {
  private buckets = new Map<string, { count: number; resetMs: number }>();
  private sweepAt = MEMORY_SWEEP_FLOOR;
  async hit(key: string, windowMs: number) {
    const now = Date.now();
    const b = this.buckets.get(key);
    // Return a snapshot, never the live bucket: the caller reads the result
    // after an `await`, and hits from other requests processed in the same
    // tick would otherwise all be seen as the final, highest count.
    if (!b || b.resetMs <= now) {
      const resetMs = now + windowMs;
      this.buckets.set(key, { count: 1, resetMs });
      // Opportunistic cleanup of expired buckets, amortised: see nextSweepSize().
      if (this.buckets.size > this.sweepAt) {
        for (const [k, v] of this.buckets) if (v.resetMs <= now) this.buckets.delete(k);
        this.sweepAt = nextSweepSize(this.buckets.size);
      }
      return { count: 1, resetMs };
    }
    return { count: ++b.count, resetMs: b.resetMs };
  }
}

/**
 * Fixed-window rate limiter. Throws {@link TooManyRequestsError} (mapped to
 * `429`) when a key exceeds `max` requests inside `windowMs`. Adds
 * `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`
 * headers on every response (unless `legacyHeaders: false`), the IETF
 * `RateLimit` / `RateLimit-Policy` headers when `standardHeaders: "draft-8"`,
 * plus `Retry-After` on `429` responses (unless disabled).
 *
 * The default `store` is an in-memory map that **only** survives within a
 * single process. For multi-instance deployments pass a shared store — the
 * package ships `redisRateLimitStore` from `@daloyjs/core/rate-limit-redis`
 * as a Redis backend.
 *
 * The default key is per client: the unspoofable TCP peer (`peer:<ip>`,
 * IPv6 grouped per `ipv6Subnet`), so one caller cannot exhaust everyone's
 * budget. Behind a reverse proxy every request shares the proxy's address, so
 * configure `trustedProxies` / `trustProxyHeaders` to key on the real client,
 * or supply a custom `keyGenerator` (e.g. the authenticated user id). Runtimes
 * that expose no peer address fall back to one shared `"global"` bucket.
 *
 * Registration order remains security-significant: a limiter placed before a
 * `preBody` auth hook counts rejected credentials and can replace the later
 * `401` with `429`, without consuming the request body. On ordinary accepted
 * requests it retains the validated `beforeHandle` timing.
 *
 * @example
 * ```ts
 * import { rateLimit } from "@daloyjs/core";
 *
 * app.use(rateLimit({
 *   windowMs: 60_000,
 *   max: 100,
 *   keyGenerator: (ctx) => (ctx.state.user as { id: string })?.id ?? "anonymous",
 * }));
 * ```
 *
 * @param opts - Rate-limit configuration.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @throws Error when `windowMs` is not a positive integer or `max` is not a
 *   non-negative integer (NaN, Infinity, negative or fractional values would
 *   disable the limit; `max: 0` refuses every request), or when
 *   `standardHeaders` is not `"draft-8"`.
 * @since 0.1.0
 */
export function rateLimit(opts: RateLimitOptions): Hooks {
  // `count > NaN` / `count > Infinity` is never true and a zero or negative
  // window resets every hit, so any of these silently disables the limit.
  assertPositiveInteger("windowMs", opts.windowMs, "rateLimit()");
  // `max: 0` is a deliberate "refuse everything" (e.g. maintenance), so only
  // NaN, Infinity, negatives and fractions are refused here.
  if (!Number.isInteger(opts.max) || opts.max < 0) {
    throw new Error(
      `rateLimit(): max must be a non-negative integer (got ${String(opts.max)}). ` +
      `A value read from an unset environment variable (Number(undefined) is NaN) ` +
      `would otherwise disable the limit.`,
    );
  }
  if (opts.standardHeaders !== undefined && opts.standardHeaders !== "draft-8") {
    throw new Error(
      `rateLimit(): standardHeaders must be "draft-8" (got ${JSON.stringify(opts.standardHeaders)}).`,
    );
  }
  const legacyHeaders = opts.legacyHeaders !== false;
  // Static per limiter, so it is built once rather than per request.
  const policyName =
    opts.standardHeaders === "draft-8"
      ? `"${opts.max}-in-${Math.ceil(opts.windowMs / 1000)}sec"`
      : undefined;
  const policyHeader =
    policyName !== undefined
      ? `${policyName}; q=${opts.max}; w=${Math.ceil(opts.windowMs / 1000)}`
      : undefined;
  let store: RateLimitStore;
  if (opts.store) {
    store = opts.store;
  } else if (opts.groupId) {
    let shared = SHARED_RATE_LIMIT_STORES.get(opts.groupId);
    if (!shared) {
      shared = new MemoryStore();
      SHARED_RATE_LIMIT_STORES.set(opts.groupId, shared);
    }
    store = shared;
  } else {
    store = new MemoryStore();
  }
  const groupPrefix = opts.groupId ? `${opts.groupId}:` : "";
  const hops = resolveForwardedTrust("rateLimit()", opts);
  const proxyMatchers = resolveTrustedProxyMatchers("rateLimit()", opts);
  const ipv6Subnet = resolveIpv6Subnet("rateLimit()", opts.ipv6Subnet);
  const inherited = declaresNoClientTrust(opts) ? appProxyAwareKey(ipv6Subnet) : undefined;
  const keyOf =
    opts.keyGenerator ??
    inherited?.keyOf ??
    defaultForwardedRateLimitKey(hops, proxyMatchers, true, ipv6Subnet);

  const enforce = async (ctx: RateLimitContext) => {
    const key = `${groupPrefix}${keyOf(ctx)}`;
    let hit: { count: number; resetMs: number };
    try {
      hit = await store.hit(key, opts.windowMs);
    } catch (err) {
      // The store could not count this request (a fail-closed Redis store
      // during an outage, a custom store that threw). The request is refused
      // either way; say `503` so clients and load balancers treat it as a
      // retryable dependency outage instead of an application `500`. A store
      // that throws an HttpError has chosen its own answer; keep it.
      if (err instanceof HttpError) throw err;
      throw storeUnavailable(err);
    }
    const { count, resetMs } = hit;
    const remaining = Math.max(0, opts.max - count);
    if (legacyHeaders) {
      ctx.set.headers.set("x-ratelimit-limit", String(opts.max));
      ctx.set.headers.set("x-ratelimit-remaining", String(remaining));
      ctx.set.headers.set("x-ratelimit-reset", String(Math.ceil(resetMs / 1000)));
    }
    if (policyHeader !== undefined) {
      ctx.set.headers.set("ratelimit-policy", policyHeader);
      const resetIn = Math.max(0, Math.ceil((resetMs - Date.now()) / 1000));
      ctx.set.headers.set("ratelimit", `${policyName}; r=${remaining}; t=${resetIn}`);
    }
    if (count > opts.max) {
      const retry = Math.max(0, Math.ceil((resetMs - Date.now()) / 1000));
      throw new TooManyRequestsError(opts.retryAfter !== false ? retry : undefined);
    }
    return undefined;
  };
  const hooks: Hooks = { beforeHandle: enforce };
  (hooks as Record<PropertyKey, unknown>)[EARLY_REJECTION_HOOK_MARKER] = [enforce];
  if (inherited) (hooks as Record<PropertyKey, unknown>)[APP_BEHIND_PROXY_HOOK] = inherited.receive;
  return stampForwardedTrust(hooks, "rateLimit()", opts);
}

/**
 * Registration-time hook key. When a guard stores a function under it, the
 * App calls that function once, as the hooks are registered, with its
 * resolved `behindProxy` posture. Guards use it to key on the real client
 * instead of on the proxy. Must match the string read in `app.ts`.
 * @internal
 */
const APP_BEHIND_PROXY_HOOK = Symbol.for("daloyjs.hooks.appBehindProxy");

/** True when a guard was given none of its own client-identity trust options. */
function declaresNoClientTrust(opts: {
  keyGenerator?: unknown;
  trustProxyHeaders?: boolean;
  trustedHops?: number;
  trustedProxies?: readonly string[];
}): boolean {
  // An explicit `trustProxyHeaders: false` is a deliberate "never trust
  // forwarded headers", so it must not inherit the App's proxy posture.
  return (
    opts.keyGenerator === undefined &&
    opts.trustProxyHeaders === undefined &&
    opts.trustedHops === undefined &&
    opts.trustedProxies === undefined
  );
}

/**
 * Default key that follows the App's `behindProxy` posture once the App
 * reports it at registration (see {@link APP_BEHIND_PROXY_HOOK}). The client
 * IP comes from {@link resolveClientIp}, which reads `X-Forwarded-For` from
 * the right (the slot the trusted proxy appended) and, for `{ cidrs }`, only
 * when the TCP peer is one of those proxies. With no posture, `"none"`, or two
 * Apps reporting different postures for the same guard instance, it keys on
 * the TCP peer exactly as before. A request with no resolvable client IP
 * shares `"global"`, as it did before. On edge platforms (no TCP peer) that
 * is every request unless `behindProxy` names the proxy hops, so the App may
 * pass `onSharedBucket`, called once, the first time a request falls back to
 * `"global"`, to make that silent degradation visible.
 */
function appProxyAwareKey(ipv6Subnet: number): {
  keyOf: (ctx: RateLimitContext) => string;
  receive: (cfg: unknown, onSharedBucket?: () => void) => void;
} {
  let posture: BehindProxyConfig | undefined;
  let received = false;
  let conflicted = false;
  let notifyShared: (() => void) | undefined;
  const receive = (cfg: unknown, onSharedBucket?: () => void): void => {
    if (onSharedBucket !== undefined && notifyShared === undefined) notifyShared = onSharedBucket;
    if (conflicted) return;
    if (!received) {
      received = true;
      posture = cfg as BehindProxyConfig | undefined;
      return;
    }
    if (JSON.stringify(cfg) !== JSON.stringify(posture)) {
      conflicted = true;
      posture = undefined;
    }
  };
  const shared = (): string => {
    const notify = notifyShared;
    if (notify !== undefined) {
      notifyShared = undefined;
      notify();
    }
    return "global";
  };
  const keyOf = (ctx: RateLimitContext): string => {
    const cfg = posture;
    if (cfg === undefined || cfg === "none") {
      const key = peerRateLimitKey(ctx, ipv6Subnet);
      return key === "global" ? shared() : key;
    }
    const ip = resolveClientIp(ctx.request, cfg);
    if (ip === undefined) return shared();
    return ip === getConnInfo(ctx.request)?.remoteAddress
      ? peerRateLimitKey(ctx, ipv6Subnet)
      : ipRateLimitIdentity(ip, ipv6Subnet);
  };
  return { keyOf, receive };
}

// ---------- Login throttle ----------

/** Options for {@link loginThrottle}. All fields are optional with safe defaults. */
export interface LoginThrottleOptions {
  /** Fixed-window length in ms. Default: 15 minutes. */
  windowMs?: number;
  /** Maximum attempts before returning 429. Default: 5. */
  max?: number;
  /** Shared bucket id. Default: `"login"`. */
  groupId?: string;
  /**
   * Derive the caller key. By default: the trusted forwarded client IP when
   * proxy trust is enabled; otherwise the unspoofable TCP peer address
   * (`peer:<ip>`), falling back to one shared `"global"` bucket only when the
   * runtime exposes no peer. Never key on a raw client-supplied header.
   */
  keyGenerator?: (ctx: RateLimitContext) => string;
  /** IPv6 prefix length for the default key; see {@link RateLimitOptions.ipv6Subnet}. Default `64`. @since 1.3.7 */
  ipv6Subnet?: number;
  /** Shared store for the hard limit. Uses rateLimit()'s in-memory group bucket by default. */
  store?: RateLimitStore;
  /** Trust x-forwarded-for / x-real-ip when deriving the default key. Default: false.
   *
   * When enabled, the key is the **rightmost** `X-Forwarded-For` entry — the
   * one your immediate proxy appended — never the attacker-influenceable
   * leftmost one. Behind more than one proxy hop, set {@link trustedHops}
   * instead.
   */
  trustProxyHeaders?: boolean;
  /**
   * Declare exactly how many proxy hops sit between Daloy and the public
   * internet. Implies proxy-header trust and derives the default key that
   * many entries from the right of `X-Forwarded-For` via
   * {@link "./conn-info.js".resolveForwardedClientIp}, so rotating spoofed
   * left entries cannot evade the throttle. Must be an integer in [1, 64];
   * validated at construction. Ignored when a custom `keyGenerator` is
   * supplied.
   */
  trustedHops?: number;
  /**
   * Declare WHICH proxies are yours: an IP/CIDR allowlist for the immediate
   * peer's address. Forwarded headers feed the throttle key only when the
   * TCP socket actually talking to the adapter matches the list, so a
   * direct-to-origin attacker cannot dodge the slowdown with spoofed XFF.
   * Implies proxy-header trust at one hop unless {@link trustedHops} says
   * otherwise; validated and compiled at construction. On peer-less edge
   * platforms verification fails closed. Ignored when a custom
   * `keyGenerator` is supplied.
   */
  trustedProxies?: readonly string[];
  /** When true, set Retry-After header on 429. Default: true. */
  retryAfter?: boolean;
  /** Start slowing responses after this many attempts in the same window. Default: 2. */
  delayAfter?: number;
  /** Added delay per attempt beyond delayAfter, in ms. Default: 250. */
  delayMs?: number;
  /** Maximum slowdown delay in ms. Default: 2000. */
  maxDelayMs?: number;
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`loginThrottle(): ${name} must be a non-negative integer.`);
  }
}

function assertPositiveInteger(name: string, value: number, owner = "loginThrottle()"): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `${owner}: ${name} must be a positive integer (got ${String(value)}). ` +
      `A value read from an unset environment variable (Number(undefined) is NaN) ` +
      `would otherwise disable the limit.`,
    );
  }
}

/** Key on the unspoofable TCP peer; `"global"` only when the adapter exposed none. */
function peerRateLimitKey(ctx: RateLimitContext, ipv6Subnet: number): string {
  const peer = getConnInfo(ctx.request)?.remoteAddress;
  return peer !== undefined ? `peer:${ipRateLimitIdentity(peer, ipv6Subnet)}` : "global";
}

/**
 * Default rate-limit / login-throttle key: the spoof-resistant forwarded client
 * IP, the unspoofable TCP peer when no trustworthy forwarded identity exists,
 * or the shared `"global"` bucket only when proxy-header trust is off or the
 * adapter attached no peer metadata.
 *
 * @param hops - Trusted proxy hop count from
 *   {@link "./conn-info.js".resolveForwardedTrust}, or `undefined` when
 *   forwarded-header trust is disabled.
 * @param trustedPeers - Compiled `trustedProxies` allowlist from
 *   {@link "./conn-info.js".resolveTrustedProxyMatchers}; when supplied, the
 *   forwarded identity is honoured only for a verified proxy peer.
 * @returns A key generator suitable for {@link rateLimit} and
 *   {@link loginThrottle}.
 * @internal
 */
function defaultForwardedRateLimitKey(
  hops: number | undefined,
  trustedPeers?: readonly IpMatcher[],
  keyOnPeerWithoutProxyTrust = false,
  ipv6Subnet = 64
): (ctx: RateLimitContext) => string {
  const peerKey = (ctx: RateLimitContext) => peerRateLimitKey(ctx, ipv6Subnet);
  if (hops === undefined) return keyOnPeerWithoutProxyTrust ? peerKey : () => "global";
  return (ctx) => {
    const forwarded = resolveForwardedClientIp(ctx.request, hops, trustedPeers);
    if (forwarded !== undefined) return ipRateLimitIdentity(forwarded, ipv6Subnet);
    // Fail safe, not silent: missing/untrusted XFF must not collapse every
    // caller into one shared bucket (attacker-induced global lockout). Key on
    // the unspoofable TCP peer when the adapter exposed one — including the
    // plain `trustProxyHeaders: true` path, not only `trustedProxies`. Only a
    // truly peer-less request shares "global".
    return peerKey(ctx);
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Login throttle preset for `/login`, `/login/otp`, password reset, and
 * adjacent credential-entry routes. It combines a shared `rateLimit({ groupId })`
 * bucket with a small progressive slowdown before the hard 429 kicks in.
 *
 * Mount the same `loginThrottle()` instance (or multiple instances with the
 * same `groupId`) across related routes so an attacker cannot bypass the limit
 * by rotating between password, OTP, and reset endpoints.
 * When registered before `preBody` authentication it counts and progressively
 * delays rejected credentials without consuming a declared request body.
 * The default key is per TCP peer (not one global bucket), so one client
 * cannot lock every other user out; behind a proxy, configure
 * `trustedProxies` / `trustProxyHeaders` so the key is the real client.
 *
 * @param opts - Throttle tuning (see {@link LoginThrottleOptions}); every field has a safe default.
 * @returns A {@link Hooks} bundle ready for `app.use(...)` or per-route `hooks`.
 * @throws {Error} When `windowMs`/`max` are not positive integers or the delay options are negative.
 * @since 0.23.0
 */
export function loginThrottle(opts: LoginThrottleOptions = {}): Hooks {
  const windowMs = opts.windowMs ?? 15 * 60_000;
  const max = opts.max ?? 5;
  const delayAfter = opts.delayAfter ?? 2;
  const delayMs = opts.delayMs ?? 250;
  const maxDelayMs = opts.maxDelayMs ?? 2_000;

  assertPositiveInteger("windowMs", windowMs);
  assertPositiveInteger("max", max);
  assertNonNegativeInteger("delayAfter", delayAfter);
  assertNonNegativeInteger("delayMs", delayMs);
  assertNonNegativeInteger("maxDelayMs", maxDelayMs);

  const groupId = opts.groupId ?? "login";
  const hops = resolveForwardedTrust("loginThrottle()", opts);
  const proxyMatchers = resolveTrustedProxyMatchers("loginThrottle()", opts);
  const ipv6Subnet = resolveIpv6Subnet("loginThrottle()", opts.ipv6Subnet);
  // Without proxy trust of its own, follow the App's behindProxy posture, and
  // otherwise key on the TCP peer rather than one shared "global" bucket, so a
  // single client cannot lock every user out of the login flow.
  const inherited = declaresNoClientTrust(opts) ? appProxyAwareKey(ipv6Subnet) : undefined;
  const keyGenerator =
    opts.keyGenerator ??
    inherited?.keyOf ??
    defaultForwardedRateLimitKey(hops, proxyMatchers, true, ipv6Subnet);
  const limiter = rateLimit({
    windowMs,
    max,
    groupId,
    keyGenerator,
    ...(opts.store ? { store: opts.store } : {}),
    ...(opts.trustProxyHeaders !== undefined ? { trustProxyHeaders: opts.trustProxyHeaders } : {}),
    ...(opts.retryAfter !== undefined ? { retryAfter: opts.retryAfter } : {}),
  });
  let slowdownBuckets = SHARED_LOGIN_THROTTLE_BUCKETS.get(groupId);
  if (!slowdownBuckets) {
    slowdownBuckets = new Map<string, { count: number; resetMs: number }>();
    SHARED_LOGIN_THROTTLE_BUCKETS.set(groupId, slowdownBuckets);
  }

  let sweepAt = MEMORY_SWEEP_FLOOR;
  const enforce = async (ctx: RateLimitContext) => {
    const now = Date.now();
    const key = `${groupId}:${keyGenerator(ctx)}`;
    let bucket = slowdownBuckets.get(key);
    if (!bucket || bucket.resetMs <= now) {
      bucket = { count: 0, resetMs: now + windowMs };
      slowdownBuckets.set(key, bucket);
      // Sweep only when a bucket was added, and amortised: see nextSweepSize().
      if (slowdownBuckets.size > sweepAt) {
        for (const [bucketKey, value] of slowdownBuckets) {
          if (value.resetMs <= now) slowdownBuckets.delete(bucketKey);
        }
        sweepAt = nextSweepSize(slowdownBuckets.size);
      }
    }
    bucket.count += 1;
    if (bucket.count > delayAfter && delayMs > 0 && maxDelayMs > 0) {
      const delay = Math.min(maxDelayMs, (bucket.count - delayAfter) * delayMs);
      if (delay > 0) await wait(delay);
    }
    return limiter.beforeHandle?.(ctx as BaseContext<any, any>);
  };
  const hooks: Hooks = { beforeHandle: enforce };
  (hooks as Record<PropertyKey, unknown>)[EARLY_REJECTION_HOOK_MARKER] = [enforce];
  if (inherited) (hooks as Record<PropertyKey, unknown>)[APP_BEHIND_PROXY_HOOK] = inherited.receive;
  return stampForwardedTrust(hooks, "loginThrottle()", opts);
}

// ---------- Timing ----------

/**
 * Stamp a `Server-Timing` header (or your chosen header) on every response
 * with the handler's wall-clock duration in milliseconds. Browsers display
 * the value in the Network panel under the **Timing** column.
 *
 * @example
 * ```ts
 * import { timing } from "@daloyjs/core";
 * app.use(timing()); // Server-Timing: app;dur=12.34
 * ```
 *
 * @param headerName - Override the response header name. Default: `"server-timing"`.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.1.0
 */
export function timing(headerName = "server-timing"): Hooks {
  const now = (): number =>
    typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  return {
    beforeHandle(ctx) {
      (ctx.state as Record<string, unknown>).__start = now();
    },
    afterHandle(ctx, value) {
      const start = (ctx.state as Record<string, unknown>).__start as number | undefined;
      if (typeof start === "number") {
        ctx.set.headers.set(headerName, `app;dur=${(now() - start).toFixed(2)}`);
      }
      return value;
    },
  };
}

// ---------- Bearer auth helper ----------

/**
 * Minimal Bearer-token authentication middleware. Rejects requests with no
 * `Authorization: Bearer ...` header with `401` (and a `WWW-Authenticate`
 * challenge), and requests whose token fails `validate(token)` with `403`.
 *
 * The `validate` callback is the integration point with whatever JWT
 * verifier, opaque-token introspector, or in-memory test stub you use.
 *
 * @example
 * ```ts
 * import { bearerAuth } from "@daloyjs/core";
 * import { jwtVerify } from "jose";
 *
 * app.use(bearerAuth({
 *   realm: "books-api",
 *   validate: async (token) => {
 *     try { await jwtVerify(token, jwks); return true; } catch { return false; }
 *   },
 * }));
 * ```
 *
 * @param opts - Token validator and optional `WWW-Authenticate` realm.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.1.0
 */
/**
 * Per-request revalidation hook for {@link bearerAuth}. Runs after `validate`
 * has accepted the raw token, and is the integration point for
 * **revocation lists**, **token-version counters** ("user changed password
 * since this token was issued"), and "this token was issued before the
 * tenant was disabled" checks. Returning `false` rejects the request with
 * `403`; returning `true` or `undefined` accepts.
 *
 * @since 0.22.0
 */
export type BearerAuthVerifyHook<TCredentials = string> = (
  credentials: TCredentials,
  ctx: PreBodyContext<any>
) => boolean | void | Promise<boolean | void>;

/** Options for {@link bearerAuth}. */
export interface BearerAuthOptions {
  /**
   * Token check (signature, format, or a provider SDK's verify call). Return
   * a falsy value to reject the request with `403`, or `true` to accept it.
   *
   * Since 1.12.0 it may instead resolve to a user-shaped object, which is
   * stamped on `ctx.state.user`, so `requireScopes()` (reading `scopes`) and
   * `requireRoles()` (reading `claims`, or the object itself) work with any
   * verifier, not only `jwk()`. Return `{ sub, scopes, claims }` to match
   * the shape `jwk()` produces.
   */
  validate: (token: string) => boolean | object | Promise<boolean | object>;
  /** WWW-Authenticate realm. Default: `"api"`. */
  realm?: string;
  /**
   * Optional per-request revalidation hook. Called after `validate`
   * accepts the token. Returning `false` rejects the request with `403`;
   * returning `true` or `undefined` accepts. Use for revocation lists,
   * token-version counters, etc. Since 1.20.0 it runs before the `validate`
   * object is stamped on `ctx.state.user`, so a revoked token never sets it.
   *
   * @since 0.22.0
   */
  verify?: BearerAuthVerifyHook<string>;
}

/**
 * Minimal Bearer-token authentication middleware. Rejects requests with no
 * `Authorization: Bearer ...` header with `401` (and a `WWW-Authenticate`
 * challenge), and requests whose token fails `validate(token)` (or the
 * optional per-request `verify(token, ctx)` revalidation hook) with `403`.
 * A token containing whitespace or a comma (including comma-joined duplicate
 * `Authorization` headers) is a `401` and never reaches `validate`; any other
 * token shape is passed through verbatim.
 *
 * The `validate` callback is the integration point with whatever JWT
 * verifier, opaque-token introspector, or in-memory test stub you use. When
 * it resolves to an object, that object becomes `ctx.state.user`, which is
 * what `requireScopes()` and `requireRoles()` authorize against. The
 * optional `verify` hook is the integration point for revocation
 * lists, token-version counters, and other per-request invalidation checks
 * that `validate` cannot answer statelessly.
 * Both checks run before request-body I/O; `verify` receives a
 * {@link PreBodyContext} whose `body` is always `undefined`.
 *
 * A missing or malformed header answers `401` with
 * `WWW-Authenticate: Bearer realm="..."`. A token that `validate` rejects
 * answers `401` with `error="invalid_token"` added (RFC 6750), the same
 * status `jwk()` gives an expired or wrongly signed token. A `verify` that
 * returns `false` answers `403`, as it does in `jwk()`.
 *
 * @example
 * ```ts
 * import { bearerAuth } from "@daloyjs/core";
 * import { jwtVerify } from "jose";
 *
 * app.use(bearerAuth({
 *   realm: "books-api",
 *   validate: async (token) => {
 *     try { await jwtVerify(token, jwks); return true; } catch { return false; }
 *   },
 *   verify: async (token, _ctx) => !(await revoked.has(hash(token))),
 * }));
 * ```
 *
 * @param opts - Token validator, optional revalidation hook, and realm.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.1.0
 */
export function bearerAuth(opts: BearerAuthOptions): Hooks {
  const options = opts as BearerAuthOptions | undefined;
  if (!options || typeof options.validate !== "function") {
    throw new Error("bearerAuth(): validate must be a function.");
  }
  const realm = options.realm ?? "api";
  if (/["\r\n\0]/.test(realm)) {
    throw new Error("bearerAuth(): realm must not contain quotes, CR, LF, or NUL bytes.");
  }
  const challenge = `Bearer realm="${realm}"`;
  const invalidChallenge = `${challenge}, error="invalid_token"`;
  const unauthorized = (wwwAuthenticate: string): Response =>
    new Response(
      JSON.stringify({
        type: "https://daloyjs.dev/errors/unauthorized",
        title: "Unauthorized",
        status: 401,
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/problem+json",
          "www-authenticate": wwwAuthenticate,
          "cache-control": "no-store",
        },
      }
    );
  // Thrown, like every other credential rejection, so limiters registered
  // ahead of auth count it and `some()` / `every()` treat it as a refusal.
  const invalidToken = (): HttpError =>
    new HttpError(
      401,
      { type: "https://daloyjs.dev/errors/unauthorized", title: "Unauthorized" },
      { "www-authenticate": invalidChallenge, "cache-control": "no-store" }
    );
  return stampAuthHook({
    async preBody(ctx) {
      const token = parseBearerToken(ctx.request.headers.get("authorization"));
      if (token === undefined) return unauthorized(challenge);
      // A token `validate` does not accept (expired, wrongly signed, unknown)
      // is `401 invalid_token` per RFC 6750 section 3.1, the status OAuth
      // clients refresh on, and what `jwk()` answers for the same case. A
      // `verify` refusal stays `403`, as in `jwk()`.
      const ok = await options.validate(token);
      if (!ok) throw invalidToken();
      if (options.verify) {
        const verified = await options.verify(token, ctx);
        if (verified === false) throw new ForbiddenError("Token revoked");
      }
      // Stamp the principal only once verify() accepted it, so a revoked
      // token never leaves an identity on ctx.state for later hooks to read.
      if (typeof ok === "object") (ctx.state as Record<string, unknown>).user = ok;
      markAuthPassed(ctx);
      return undefined;
    },
  }, true);
}

// ---------- CSRF (double-submit cookie) ----------

/**
 * Cookie attributes for the CSRF token cookie. The token cookie must be
 * **readable by client-side JavaScript** (so the SPA can mirror it into a
 * request header), so `HttpOnly` is intentionally not configurable.
 */
export interface CsrfCookieOptions {
  /** `Strict` | `Lax` | `None`. Default: `"Lax"`. */
  sameSite?: "Strict" | "Lax" | "None";
  /** Default: `true`. Required when `sameSite` is `"None"`. */
  secure?: boolean;
  /** Default: `"/"`. */
  path?: string;
  /** Optional `Domain=` attribute. Cannot be combined with a `__Host-` cookie name. */
  domain?: string;
  /** Optional `Max-Age=` (seconds). When omitted the cookie is a session cookie. */
  maxAgeSeconds?: number;
  /** Emit `Partitioned` (CHIPS) for cross-site contexts. Default: `false`. */
  partitioned?: boolean;
}

/** Options for {@link csrf}. See {@link CsrfOptions.strategy} for mode details. */
export interface CsrfOptions {
  /**
   * Validation strategy.
   *
   * - `"double-submit"` (default): classic stateless double-submit cookie. A
   *   random token is set in a cookie and must be echoed back in a request
   *   header (default `x-csrf-token`). Compared via timing-safe equality.
   * - `"fetch-metadata"`: tokenless protection that relies on `Sec-Fetch-Site`
   *   (and `Origin` / `Referer` as backstops). Modern browsers always send
   *   `Sec-Fetch-Site`; cross-origin requests are rejected with `403`
   *   regardless of any cookie state. No cookie is issued in this mode.
   * - `"both"`: require BOTH the fetch-metadata check AND the double-submit
   *   cookie to succeed. Use this if you want defense-in-depth.
   *
   * @default "double-submit"
   * @since 0.12.0
   */
  strategy?: "double-submit" | "fetch-metadata" | "both";
  /**
   * Allowlist of origins permitted when `Sec-Fetch-Site` is missing
   * (legacy browsers) or `cross-site`/`same-site`. Used by
   * `"fetch-metadata"` and `"both"`. May be an array of full origins
   * (`"https://app.example.com"`) or a predicate.
   */
  allowedOrigins?: string[] | ((origin: string) => boolean);
  /**
   * Cookie name carrying the CSRF token. Default: `"__Host-daloy.csrf"`.
   * `__Host-` prefixed names require `secure: true`, `path: "/"`, and no `domain`.
   * The middleware enforces those constraints at construction time.
   */
  cookieName?: string;
  /** Request header that must echo the cookie value. Default: `"x-csrf-token"`. */
  headerName?: string;
  /** Methods that skip token validation but still receive a cookie. Default: GET/HEAD/OPTIONS. */
  ignoreMethods?: string[];
  /** Cookie attributes (see {@link CsrfCookieOptions}). */
  cookieOptions?: CsrfCookieOptions;
  /** Override the random token generator (32 bytes URL-safe by default). */
  generator?: () => string;
}

const CSRF_STATE_TOKEN = "csrfToken";
const CSRF_STATE_ISSUED = "__csrfIssued";

function generateCsrfToken(): string {
  const cryptoApi: Crypto | undefined = (globalThis as any).crypto;
  if (cryptoApi?.getRandomValues) {
    const buf = new Uint8Array(32);
    cryptoApi.getRandomValues(buf);
    return Array.from(buf, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID().replace(/-/g, "");
  throw new Error(
    "csrf(): WebCrypto is required for the default token generator. Pass a custom generator to csrf({ generator })."
  );
}

function csrfCookieAttributes(
  opts: Required<CsrfCookieOptions>
): CsrfCookieOptions & { httpOnly: false } {
  return {
    sameSite: opts.sameSite,
    secure: opts.secure,
    path: opts.path,
    domain: opts.domain || undefined,
    maxAgeSeconds: opts.maxAgeSeconds,
    partitioned: opts.partitioned,
    httpOnly: false,
  };
}

/**
 * CSRF protection middleware.
 *
 * Two strategies are supported (see {@link CsrfOptions.strategy}):
 *
 * - **`"double-submit"`** (default) — On safe methods (`GET`/`HEAD`/`OPTIONS`)
 *   ensures the client has a CSRF cookie; if missing, issues a fresh token
 *   and sets it via `Set-Cookie` on the response. The token is exposed on
 *   `ctx.state.csrfToken` so handlers can render it into HTML. On mutating
 *   methods, requires that an `x-csrf-token` request header (name
 *   configurable) matches the cookie value via timing-safe comparison. A
 *   missing or mismatched token rejects the request with `403 Forbidden`.
 *
 * - **`"fetch-metadata"`** — Tokenless. Requires `Sec-Fetch-Site` to be
 *   `same-origin` or `none` on mutating requests. Cross-origin requests with
 *   no allowlisted `Origin`/`Referer` are rejected with `403`. No cookie is
 *   issued or required. Robust on every browser shipped since 2020.
 *
 * - **`"both"`** — Requires the fetch-metadata check AND the double-submit
 *   cookie check to pass. Useful when you want defense-in-depth.
 *
 * @example Fetch-Metadata mode (recommended for new apps)
 * ```ts
 * app.use(csrf({
 *   strategy: "fetch-metadata",
 *   allowedOrigins: ["https://app.example.com"],
 * }));
 * ```
 *
 * @param opts - Strategy, cookie/header names, and cookie attributes (see {@link CsrfOptions}).
 * @returns A {@link Hooks} bundle ready for `app.use(...)`, stamped with {@link CSRF_HOOK_MARKER}.
 * @throws {Error} When `strategy` is unknown or the cookie name/attributes are invalid
 * (e.g. `__Host-` prefix without `secure: true`, `path: "/"`, and no `domain`).
 */
export function csrf(opts: CsrfOptions = {}): Hooks {
  const strategy = opts.strategy ?? "double-submit";
  if (strategy !== "double-submit" && strategy !== "fetch-metadata" && strategy !== "both") {
    throw new Error('csrf(): strategy must be "double-submit", "fetch-metadata", or "both".');
  }
  const cookieName = opts.cookieName ?? "__Host-daloy.csrf";
  const headerName = sanitizeHeaderName(opts.headerName ?? "x-csrf-token").toLowerCase();
  const ignore = new Set(
    (opts.ignoreMethods ?? ["GET", "HEAD", "OPTIONS"]).map((m) => m.toUpperCase())
  );
  // CSRF exists to protect state-changing methods; exempting one turns the
  // protection off for exactly the requests it is for.
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    if (ignore.has(method)) {
      throw new Error(
        `csrf(): ignoreMethods must not include ${method}. State-changing requests are the ones ` +
        `CSRF protection is for; exempt a specific route with except() instead.`
      );
    }
  }
  if (typeof opts.allowedOrigins === "function") {
    let acceptsAny = false;
    try {
      acceptsAny = opts.allowedOrigins(CORS_CANARY_ORIGIN) === true;
    } catch {
      // A predicate that throws on an unexpected origin is not permissive.
    }
    if (acceptsAny) {
      throw new Error(
        `csrf(): the allowedOrigins predicate accepted the test origin ${CORS_CANARY_ORIGIN}, so it ` +
        "would trust every site and switch the origin check off. Check origins exactly."
      );
    }
  }
  const generator = opts.generator ?? generateCsrfToken;

  const originAllowed = (origin: string | null): boolean => {
    if (!origin) return false;
    if (Array.isArray(opts.allowedOrigins)) return opts.allowedOrigins.includes(origin);
    if (typeof opts.allowedOrigins === "function") return opts.allowedOrigins(origin);
    return false;
  };

  const checkFetchMetadata = (req: Request): void => {
    const site = req.headers.get("sec-fetch-site");
    if (site === "same-origin" || site === "none") return;
    if (site !== null) {
      // Browser sent Sec-Fetch-Site and it is same-site/cross-site: reject
      // unless the caller explicitly allowlisted the Origin.
      if (originAllowed(req.headers.get("origin"))) return;
      throw new ForbiddenError("CSRF: cross-origin request rejected (Sec-Fetch-Site)");
    }
    // Legacy browser without Fetch-Metadata: fall back to Origin/Referer allowlist.
    const origin = req.headers.get("origin");
    if (origin && originAllowed(origin)) return;
    const referer = req.headers.get("referer");
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (originAllowed(refOrigin)) return;
      } catch {
        /* fall through to rejection */
      }
    }
    throw new ForbiddenError("CSRF: request origin could not be verified");
  };

  const wantsDoubleSubmit = strategy === "double-submit" || strategy === "both";

  const cookieOverrides = opts.cookieOptions ?? {};
  const cookieOpts: Required<CsrfCookieOptions> = {
    sameSite: cookieOverrides.sameSite ?? "Lax",
    secure: cookieOverrides.secure ?? true,
    path: cookieOverrides.path ?? "/",
    domain: cookieOverrides.domain ?? "",
    maxAgeSeconds: cookieOverrides.maxAgeSeconds ?? 0,
    partitioned: cookieOverrides.partitioned ?? false,
  };
  if (wantsDoubleSubmit) {
    assertCookieAttributes({
      scope: "csrf()",
      name: cookieName,
      attributes: csrfCookieAttributes(cookieOpts),
    });
  }

  const hooks: Hooks = {
    beforeHandle(ctx) {
      const method = ctx.request.method.toUpperCase();
      const isSafe = ignore.has(method);

      if (!isSafe && (strategy === "fetch-metadata" || strategy === "both")) {
        checkFetchMetadata(ctx.request);
      }

      if (!wantsDoubleSubmit) return undefined;

      const existing = readRequestCookie(ctx.request.headers.get("cookie"), cookieName);

      if (isSafe) {
        if (existing) {
          (ctx.state as Record<string, unknown>)[CSRF_STATE_TOKEN] = existing;
        } else {
          const token = generator();
          if (!token) throw new Error("csrf(): generator returned an empty token.");
          (ctx.state as Record<string, unknown>)[CSRF_STATE_TOKEN] = token;
          (ctx.state as Record<string, unknown>)[CSRF_STATE_ISSUED] = token;
        }
        return undefined;
      }

      const provided = ctx.request.headers.get(headerName);
      if (!existing || !provided || !timingSafeEqual(existing, provided)) {
        throw new ForbiddenError("CSRF token missing or invalid");
      }
      (ctx.state as Record<string, unknown>)[CSRF_STATE_TOKEN] = existing;
      return undefined;
    },
    onSend(res, ctx) {
      if (!ctx || !wantsDoubleSubmit) return undefined;
      const issued = (ctx.state as Record<string, unknown>)[CSRF_STATE_ISSUED] as
        string | undefined;
      if (!issued) return undefined;
      res.headers.append(
        "set-cookie",
        serializeCookie(cookieName, issued, csrfCookieAttributes(cookieOpts))
      );
      return undefined;
    },
  };
  (hooks as Record<PropertyKey, unknown>)[CSRF_HOOK_MARKER] = true;
  return hooks;
}

// ---------- Basic auth ----------

/** Options for {@link basicAuth}. */
export interface BasicAuthOptions {
  /**
   * Verify the supplied credentials. Must use a constant-time password
   * comparison and treat unknown usernames identically to wrong passwords
   * (to avoid username enumeration via timing). Return a falsy value to
   * reject the request with `401`.
   *
   * The resolved value (when truthy) can be either `true` or a user-shaped
   * object that will be stamped on `ctx.state.user`.
   */
  verify: (
    username: string,
    password: string
  ) => boolean | Promise<boolean> | object | Promise<object | boolean>;
  /** WWW-Authenticate realm. Default: `"api"`. */
  realm?: string;
  /**
   * Maximum length (bytes) of the `Authorization: Basic ...` value, after
   * the scheme prefix. Defaults to 1024 base64 bytes, which decodes to at
   * most 768 credential bytes. Oversize values are rejected with `401`
   * without invoking `verify`.
   */
  maxCredentialBytes?: number;
  /**
   * Typed-context callback fired after `verify` accepts the credentials and
   * after the framework has stamped `ctx.state.user`. Use this to decorate
   * `ctx.state` with extra fields (typed via `AppState`) so handlers do not
   * re-parse the `Authorization` header in every route.
   * Runs before request-body I/O with a {@link PreBodyContext}; `ctx.body` is
   * always `undefined`.
   *
   * @since 0.22.0
   */
  onAuthSuccess?: (
    creds: { username: string; password: string },
    ctx: PreBodyContext<any>
  ) => void | Promise<void>;
}

const BASIC_AUTH_TOKEN_RE = /^Basic\s+([A-Za-z0-9+/=]+)$/i;

function decodeBasic(token: string): { user: string; pass: string } | null {
  let binary: string;
  try {
    binary = atob(token);
  } catch {
    return null;
  }

  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);

  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }

  // Reject embedded NUL: never legal in usernames/passwords.
  if (raw.indexOf("\0") !== -1) return null;
  const separatorIndex = raw.indexOf(":");
  if (separatorIndex < 0) return null;
  return { user: raw.slice(0, separatorIndex), pass: raw.slice(separatorIndex + 1) };
}

function basicAuthChallenge(realm: string): Response {
  return new Response(
    JSON.stringify({
      type: "https://daloyjs.dev/errors/unauthorized",
      title: "Unauthorized",
      status: 401,
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/problem+json",
        "www-authenticate": `Basic realm="${realm}", charset="UTF-8"`,
        "cache-control": "no-store",
      },
    }
  );
}

/**
 * HTTP Basic Authentication middleware (RFC 7617).
 *
 * The `verify` callback is the integration point with whatever credential
 * store you use. **It must use a constant-time password comparison** —
 * pair it with {@link timingSafeEqual} or a password-hash library that
 * provides timing-safe verification. Unknown usernames should be
 * indistinguishable from wrong passwords (perform the hash either way).
 *
 * @example
 * ```ts
 * import { basicAuth, timingSafeEqual } from "@daloyjs/core";
 *
 * app.use(basicAuth({
 *   realm: "books-api",
 *   verify: (user, pass) => {
 *     const okUser = timingSafeEqual(user, "admin");
 *     const okPass = timingSafeEqual(pass, process.env.ADMIN_PASSWORD ?? "");
 *     return okUser && okPass;
 *   },
 * }));
 * ```
 *
 * @param opts - Credential verifier, realm, and max credential size.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @since 0.12.0
 */
export function basicAuth(opts: BasicAuthOptions): Hooks {
  const options = opts as BasicAuthOptions | undefined;
  if (!options || typeof options.verify !== "function") {
    throw new Error("basicAuth(): verify must be a function.");
  }
  const realm = options.realm ?? "api";
  // Reject CRLF in realm at construction time so it can never reach a
  // response header.
  if (/["\r\n\0]/.test(realm)) {
    throw new Error("basicAuth(): realm must not contain quotes, CR, LF, or NUL bytes.");
  }
  const maxBytes = options.maxCredentialBytes ?? 1024;
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new Error("basicAuth(): maxCredentialBytes must be a positive integer.");
  }
  return stampAuthHook({
    async preBody(ctx) {
      const header = ctx.request.headers.get("authorization") ?? "";
      const match = BASIC_AUTH_TOKEN_RE.exec(header);
      if (!match || match[1]!.length > maxBytes) return basicAuthChallenge(realm);
      const creds = decodeBasic(match[1]!);
      if (!creds) return basicAuthChallenge(realm);
      const result = await options.verify(creds.user, creds.pass);
      if (!result) return basicAuthChallenge(realm);
      (ctx.state as Record<string, unknown>).user =
        typeof result === "object" ? result : { username: creds.user };
      if (options.onAuthSuccess) {
        await options.onAuthSuccess({ username: creds.user, password: creds.pass }, ctx);
      }
      markAuthPassed(ctx);
      return undefined;
    },
  }, true);
}

// ---------- requireScopes ----------

/**
 * Marker stamped on the per-request `state` bag so multiple `requireScopes()`
 * hooks in the same chain aggregate their required scopes into one combined
 * `WWW-Authenticate: Bearer scope="..."` challenge instead of each emitting a
 * separate `401` with only its own scopes.
 *
 * @since 0.21.0
 */
export const REQUIRE_SCOPES_AGGREGATE_KEY = "__daloyRequiredScopes" as const;

/** Marker on the `Hooks` object returned by {@link requireScopes}, used to detect installed scope guards. */
export const REQUIRE_SCOPES_HOOK_MARKER: unique symbol = Symbol.for(
  "daloyjs.middleware.requireScopes"
);

function validateScopeList(scopes: unknown): readonly string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error("requireScopes(): scopes must be a non-empty array of strings.");
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of scopes) {
    if (typeof s !== "string" || s.length === 0) {
      throw new Error("requireScopes(): every scope must be a non-empty string.");
    }
    // RFC 6749 §3.3: scope values must not contain double-quote, backslash, or
    // control characters; rejecting them at construction time means the
    // WWW-Authenticate challenge cannot be malformed by user input.
    if (/["\\\x00-\x1F\x7F]/.test(s)) {
      throw new Error(`requireScopes(): scope "${s}" contains an illegal character.`);
    }
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * Options for {@link requireScopes}.
 *
 * @since 1.10.0
 */
export interface RequireScopesOptions {
  /**
   * Lifecycle phase the scope check runs in. `"beforeHandle"` runs after the
   * request body is read and validated, so a caller with too few scopes and a
   * malformed body gets `400`. `"preBody"` runs before any body I/O, right
   * after `preBody` authentication such as `jwk()` / `bearerAuth()`, so an
   * under-scoped caller always gets `403` and its body is never parsed. The
   * authentication hook must run first (registered earlier, or earlier inside
   * `every()`); otherwise every request is a `401`.
   *
   * @defaultValue "beforeHandle"
   */
  phase?: "beforeHandle" | "preBody";
  /**
   * How the listed scopes combine. `"all"` requires every listed scope;
   * `"any"` accepts a caller that owns at least one. `"any"` requires
   * `phase: "preBody"`: stored-response replays (`idempotency()`,
   * `responseCache()`) only understand all-of requirements, so an any-of
   * check must reject before any `beforeHandle` replay can run. Any-of guards
   * are not added to the replay scope requirements.
   *
   * @defaultValue "all"
   */
  match?: "all" | "any";
}

function readUserScopes(user: unknown): ReadonlySet<string> | null {
  if (!user || typeof user !== "object") return null;
  // Own property only: a polluted `Object.prototype.scopes` must not grant
  // anything, matching the own-property reads in `requireRoles()`.
  if (!Object.prototype.hasOwnProperty.call(user, "scopes")) return null;
  const raw = (user as { scopes?: unknown }).scopes;
  if (!Array.isArray(raw)) return null;
  const set = new Set<string>();
  for (const s of raw) if (typeof s === "string" && s.length > 0) set.add(s);
  return set;
}

/**
 * Declarative scope-check middleware for OAuth2-style bearer credentials.
 * Reads the typed `ctx.state.user.scopes` written by the upstream auth
 * helper (`bearerAuth`, `jwt`, …) and refuses the request with `401` (no
 * credentials) or `403` (valid credentials but insufficient scopes). Only an
 * **own** `scopes` property is honoured — an inherited one (a polluted
 * `Object.prototype`, a class getter) counts as no scopes, like
 * {@link requireRoles}.
 *
 * Multiple `requireScopes()` hooks in the same chain aggregate their required
 * scopes into one combined `WWW-Authenticate: Bearer scope="a b c"` challenge
 * via {@link REQUIRE_SCOPES_AGGREGATE_KEY} on `ctx.state`.
 *
 * By default the check runs in `beforeHandle`, after the body is parsed. Pass
 * `{ phase: "preBody" }` to authorize before any body I/O, and
 * `{ phase: "preBody", match: "any" }` to accept any one of several scopes;
 * see {@link RequireScopesOptions}.
 *
 * @example
 * ```ts
 * app.post(
 *   "/items",
 *   {
 *     hooks: { ...bearerAuth({ validate }), ...requireScopes(["items:write"]) },
 *     responses: { 200: { description: "ok" } },
 *   },
 *   () => ({ status: 200 as const, body: { ok: true } }),
 * );
 *
 * // Authorize before the body is read; any one listed scope is enough.
 * app.use(every(
 *   jwk({ jwks, algorithms: ["RS256"], issuer, audience }),
 *   requireScopes(["agent.chat", "agent.admin"], { phase: "preBody", match: "any" }),
 * ));
 * ```
 *
 * @param scopes - Required scope strings; must be non-empty and free of RFC 6749 illegal characters.
 * @param options - Phase and match mode; see {@link RequireScopesOptions}.
 * @returns A {@link Hooks} bundle ready for `app.use(...)` or per-route `hooks`.
 * All-of guards are stamped with {@link REQUIRE_SCOPES_HOOK_MARKER} so
 * stored-response replays require the same scopes; any-of guards are not.
 * @throws {Error} When `scopes` is empty or contains a non-string, empty, or
 * illegal-character scope, when `options` has an unknown `phase` / `match`,
 * or when `match: "any"` is not paired with `phase: "preBody"`.
 * @since 0.21.0
 */
export function requireScopes(
  scopes: readonly string[],
  options: RequireScopesOptions = {}
): Hooks {
  const required = validateScopeList(scopes);
  if (options === null || typeof options !== "object") {
    throw new Error("requireScopes(): options must be an object.");
  }
  const phase = options.phase ?? "beforeHandle";
  if (phase !== "beforeHandle" && phase !== "preBody") {
    throw new Error('requireScopes(): phase must be "beforeHandle" or "preBody".');
  }
  const match = options.match ?? "all";
  if (match !== "all" && match !== "any") {
    throw new Error('requireScopes(): match must be "all" or "any".');
  }
  // An any-of guard cannot be expressed in the all-of replay requirements, so
  // in beforeHandle a global idempotency() / responseCache() could replay a
  // stored response to a caller that owns none of the scopes before this
  // guard runs. In preBody it rejects before every beforeHandle replay.
  if (match === "any" && phase !== "preBody") {
    throw new Error(
      'requireScopes(): match "any" requires phase "preBody", so the check runs before ' +
      "stored-response replays (idempotency(), responseCache())."
    );
  }
  const anyOf = match === "any";

  const check = (ctx: PreBodyContext<any>): Response | undefined => {
    const state = ctx.state as Record<string, unknown>;
    const prior = state[REQUIRE_SCOPES_AGGREGATE_KEY];
    const aggregate: string[] = Array.isArray(prior) ? [...(prior as string[])] : [];
    // Any-of scopes stay out of the per-request aggregate: replay middleware
    // reads it as an all-of requirement and would refuse every replay.
    const challengeScopes = anyOf ? aggregate.slice() : aggregate;
    for (const s of required) if (!challengeScopes.includes(s)) challengeScopes.push(s);
    if (!anyOf) state[REQUIRE_SCOPES_AGGREGATE_KEY] = aggregate;

    const user = state.user;
    if (user === undefined || user === null) {
      const challenge = `Bearer scope="${challengeScopes.join(" ")}", error="insufficient_scope"`;
      return new Response(
        JSON.stringify({
          type: "https://daloyjs.dev/errors/unauthorized",
          title: "Unauthorized",
          status: 401,
          detail: `Missing credentials. Required scopes: ${challengeScopes.join(", ")}.`,
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/problem+json",
            "www-authenticate": challenge,
            "cache-control": "no-store",
          },
        }
      );
    }

    const owned = readUserScopes(user);
    if (anyOf) {
      if (owned === null || !required.some((s) => owned.has(s))) {
        throw new ForbiddenError(`Missing an accepted scope (any of): ${required.join(", ")}.`);
      }
      return undefined;
    }
    const missing = owned === null ? aggregate.slice() : aggregate.filter((s) => !owned.has(s));
    if (missing.length > 0) {
      throw new ForbiddenError(`Missing required scope(s): ${missing.join(", ")}.`);
    }
    return undefined;
  };
  if (phase === "beforeHandle" && options.phase === undefined) {
    (check as unknown as Record<PropertyKey, unknown>)[PRE_BODY_SAFE_HOOK_MARKER] = true;
  }
  const hooks: Hooks = phase === "preBody" ? { preBody: check } : { beforeHandle: check };
  if (!anyOf) (hooks as Record<PropertyKey, unknown>)[REQUIRE_SCOPES_HOOK_MARKER] = required;
  return hooks;
}

// ---------- requireRoles ----------

/**
 * Reads the roles (or groups, permissions, or any other list-valued claim)
 * granted to the authenticated caller from its verified claims.
 *
 * Receives the verified claims object (`ctx.state.user.claims` from `jwk()`,
 * or `ctx.state.user` itself when an auth helper stamped a plain object).
 * Return the granted values, or `undefined` when the caller has none.
 *
 * @since 1.12.0
 */
export type RoleClaimReader = (claims: Readonly<Record<string, unknown>>) => unknown;

/**
 * Options for {@link requireRoles}.
 *
 * @since 1.12.0
 */
export interface RequireRolesOptions {
  /**
   * Where the granted roles live. A string names one top-level claim, read
   * verbatim (so namespaced names such as `"https://example.com/roles"` or
   * `"cognito:groups"` work); its value may be an array of strings or a
   * space-delimited string. Pass a {@link RoleClaimReader} for nested or
   * object-shaped claims, e.g. Keycloak's `realm_access.roles`.
   *
   * @defaultValue "roles"
   */
  claim?: string | RoleClaimReader;
  /**
   * `"all"` requires every listed role; `"any"` accepts the caller when it
   * holds at least one of them.
   *
   * @defaultValue "all"
   */
  match?: "all" | "any";
}

function validateRoleList(roles: unknown): readonly string[] {
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new Error("requireRoles(): roles must be a non-empty array of strings.");
  }
  const out: string[] = [];
  for (const role of roles) {
    if (typeof role !== "string" || role.length === 0) {
      throw new Error("requireRoles(): every role must be a non-empty string.");
    }
    if (/[\x00-\x1F\x7F]/.test(role)) {
      throw new Error("requireRoles(): roles must not contain control characters.");
    }
    if (!out.includes(role)) out.push(role);
  }
  return out;
}

function claimsOf(user: object): Readonly<Record<string, unknown>> {
  // Own property only, like the role claim itself: an inherited `claims`
  // object (a polluted prototype, a principal built with Object.create) must
  // not supply roles.
  const claims = Object.hasOwn(user, "claims") ? (user as { claims?: unknown }).claims : undefined;
  return (claims !== null && typeof claims === "object" ? claims : user) as Readonly<
    Record<string, unknown>
  >;
}

function toRoleSet(value: unknown): ReadonlySet<string> {
  const set = new Set<string>();
  if (typeof value === "string") {
    for (const piece of value.split(/\s+/)) if (piece.length > 0) set.add(piece);
  } else if (Array.isArray(value)) {
    for (const item of value) if (typeof item === "string" && item.length > 0) set.add(item);
  }
  return set;
}

/**
 * Role-, group-, or permission-based authorization for verified callers.
 *
 * Reads a list-valued claim from the caller that an upstream auth helper
 * (`jwk()`, `bearerAuth()` with a `verify` hook that sets `ctx.state.user`,
 * `basicAuth()`) has already authenticated, and refuses the request with
 * `401` when no caller is authenticated or `403` when the caller lacks the
 * required roles. Use it for IdPs that authorize by role rather than OAuth
 * scope: Entra ID app roles (`roles`), Cognito groups (`cognito:groups`),
 * Okta groups (`groups`), Auth0 RBAC (`permissions`) or namespaced claims,
 * and Keycloak realm roles (`realm_access.roles`, via a reader function).
 *
 * The check always runs in `preBody`, so an unauthorized caller is refused
 * before the body is read and before `idempotency()` / `responseCache()`
 * can replay a stored response to it. Register the auth hook first.
 *
 * Fails closed: a missing claim, a non-list value, or a reader that throws
 * all count as holding no roles. The `403` does not name the missing roles.
 *
 * @example
 * ```ts
 * import { jwk, requireRoles } from "@daloyjs/core";
 *
 * app.use(jwk({ jwks, algorithms: ["RS256"], issuer, audience }));
 *
 * app.delete(
 *   "/books/:id",
 *   { hooks: requireRoles(["Books.Admin"]), responses: { 204: { description: "Deleted" } } },
 *   () => ({ status: 204 as const, body: undefined }),
 * );
 *
 * // Keycloak realm roles, any one is enough:
 * requireRoles(["editor", "admin"], {
 *   claim: (c) => (c.realm_access as { roles?: unknown } | undefined)?.roles,
 *   match: "any",
 * });
 * ```
 *
 * @param roles - Required role names; must be non-empty strings without control characters.
 * @param options - Claim location and match mode; see {@link RequireRolesOptions}.
 * @returns A {@link Hooks} bundle with a `preBody` check, for `app.use(...)` or per-route `hooks`.
 * @throws {Error} When `roles` is empty or holds a non-string, empty, or control-character
 *   value, when `claim` is an empty string, a forbidden object key (`__proto__`,
 *   `constructor`, `prototype`), or neither a string nor a function, or when `match` is unknown.
 * @since 1.12.0
 */
export function requireRoles(
  roles: readonly string[],
  options: RequireRolesOptions = {}
): Hooks {
  const required = validateRoleList(roles);
  if (options === null || typeof options !== "object") {
    throw new Error("requireRoles(): options must be an object.");
  }
  const claim = options.claim ?? "roles";
  let read: RoleClaimReader;
  if (typeof claim === "string") {
    if (claim.length === 0 || isForbiddenObjectKey(claim)) {
      throw new Error("requireRoles(): claim must be a non-empty, non-reserved claim name.");
    }
    read = (claims) => (Object.prototype.hasOwnProperty.call(claims, claim) ? claims[claim] : undefined);
  } else if (typeof claim === "function") {
    read = claim;
  } else {
    throw new Error("requireRoles(): claim must be a claim name or a reader function.");
  }
  const match = options.match ?? "all";
  if (match !== "all" && match !== "any") {
    throw new Error('requireRoles(): match must be "all" or "any".');
  }

  return {
    preBody(ctx) {
      const user = (ctx.state as Record<string, unknown>).user;
      if (user === undefined || user === null || typeof user !== "object") {
        return new Response(
          JSON.stringify({
            type: "https://daloyjs.dev/errors/unauthorized",
            title: "Unauthorized",
            status: 401,
            detail: "Missing credentials.",
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/problem+json",
              "www-authenticate": "Bearer",
              "cache-control": "no-store",
            },
          }
        );
      }
      let granted: ReadonlySet<string>;
      try {
        granted = toRoleSet(read(claimsOf(user)));
      } catch {
        granted = new Set();
      }
      const ok =
        match === "any"
          ? required.some((role) => granted.has(role))
          : required.every((role) => granted.has(role));
      if (!ok) throw new ForbiddenError("Missing a required role.");
      return undefined;
    },
  };
}

export { timingSafeEqual };
