# Security Policy

DaloyJS is a backend framework, so security issues are treated as release-blocking work. Please report suspected vulnerabilities privately before opening public issues or pull requests.

---

## Reporting a Vulnerability

Use GitHub's private vulnerability reporting for this repository:

<https://github.com/daloyjs/daloy/security/advisories/new>

If that link is unavailable, open a minimal public issue asking for a private security contact without sharing exploit details.

Please include:

- Affected version or commit.
- Runtime and adapter involved, if any.
- Reproduction steps or a small proof of concept.
- Expected impact and any known mitigations.

The RFC 9116 discovery entry point is [`security.txt`](https://daloyjs.dev/.well-known/security.txt). The maintainer rotation lives in [`SECURITY-CONTACTS.md`](SECURITY-CONTACTS.md) and is audit-gated quarterly by `pnpm verify:governance-audits`.

## Deployment and inspection boundaries

- Router method tables are isolated from object prototypes. Unregistered
  methods cannot resolve inherited properties as handlers; internal routes
  remain hidden from public dispatch and method discovery. Routing caches hold
  only validated registered static paths, never arbitrary request paths, and
  are invalidated when routes are registered.
- Set `env: "production"` explicitly when the runtime does not reliably set
  `NODE_ENV`. Environment-dependent boot diagnostics and error-detail redaction
  do not infer production from a publicly reachable endpoint. Production is
  `env: "production"`, `production: true`, or `NODE_ENV` exactly
  `production`. With no signal, or (from 1.5.4) an unrecognized `NODE_ENV`
  such as `staging` or `prod`, each would-be production refusal is logged as a
  warning instead of enforced, and 1.5.4 logs a one-time warning naming the
  unrecognized value.
- Boot guards that check for authentication (`auth:` declared, `mcpRoutes()`,
  `a2aRoutes()`, `requireAuth`) can only see that an auth-marked hook is
  *present* in the route's chain. From 1.5.4 a request-time check confirms it
  *ran*: auth hooks record a pass, and a route that requires auth whose hook
  did not run (`except()` exempted it, a permissive `some()` branch matched) is
  refused with `500` in production before its handler or a stored response,
  and logged as `auth.not_enforced` elsewhere. A custom check only counts when
  wrapped with `markAuthHook()`; what that hook verifies is still up to you.
- Trust forwarding headers only behind an enforced proxy topology. Prefer
  `trustedProxies` for middleware or `behindProxy: { cidrs: [...] }` when adapter
  peer metadata is available. IP syntax validation is not proxy authentication.
- Header-mode mTLS requires a trusted certificate-verifying terminator that
  strips incoming identity headers and replaces them. XFCC's first element is
  parsed as a proxy assertion. Append-only forwarding and fingerprint allowlists
  do not make client-supplied XFCC trustworthy; prevent direct origin access.
- `responseCache()` is a public-response cache unless a verified `principal`
  partitions it. Custom credential headers and mTLS cannot be inferred from
  `Authorization`/`Cookie` detection. Authenticate before replay, provide a
  stable principal for private content, or return `Cache-Control: no-store`.
  Use `idempotency({ scope })` for custom-credential callers and tenants.
- WAF signatures inspect bounded prefixes (default 8192 characters per value)
  and a bounded body traversal. They are not injection prevention or a complete
  payload scan. Use strict length-limited schemas, parameterized database APIs,
  output encoding, and sink-specific path validation.
- The multipart scriptable-image check inspects the first 512 bytes. Inside
  that window it decodes UTF-16, ignores comments, processing instructions and
  whitespace, and recognizes namespace-prefixed SVG roots (since 1.20.0), but it
  does not sanitize or fully decode an image. Use `magicBytes`, explicit field/file
  limits, and an isolated, maintained image decoder. Platform `formData()` may
  allocate before part-count validation; a wire-byte cap is not a heap cap.
- `fetchGuard()` is an opt-in wrapper: outbound calls are guarded only when
  they go through it (or through helpers that default to it, such as
  `createWebhookSender()` and `createA2aClient()`). The global `fetch` is not
  patched.
- `fetchGuard()` does not pin HTTPS DNS resolution; runtime-portable validation
  cannot eliminate the validation/connect race. Enforce outbound network policy
  for untrusted destinations. Never treat a WAF or URL check as a network sandbox.
- Tenant resolution selects a namespace; authorize the authenticated principal
  against that tenant separately. Pin `baseDomain` in production; the bundled
  public-suffix subset is not the complete PSL or an authorization boundary.
- Configure Redis rate-limit `onError` to return `"fail-closed"` for endpoints
  where availability must not override admission limits. `autoBan` store
  read/modify/write accounting is not a distributed atomic counter; use an
  atomic shared admission limiter for strict attempt budgets.
- Keep health/readiness/metrics on a restricted management interface and use
  tokens. Token-authenticated requests have separate rate budgets from rejected
  requests; intentionally unauthenticated endpoints still share their configured
  budget. Per-client concurrency caps do not replace a global resource limit.

## Non-human identity boundaries

DaloyJS supplies request-level controls, not an NHI lifecycle-management system.
For service-to-service JWTs, configure `jwk()` with explicit `issuer`, `audience`,
and a short `maxLifetimeSeconds`, then enforce route scopes with `requireScopes()`.
The lifetime cap must be a positive integer; it requires `exp` and checks
`exp - (iat ?? now) <= maxLifetimeSeconds`. Without the cap, expiry is checked
only when present. See the [authentication safeguards](https://daloyjs.dev/docs/security/auth-slice)
for configuration examples.

- **Offboarding and expiry:** use `jwk({ verify })`, `bearerAuth({ verify })`, or
  `createJwtVerifier({ isRevoked })` with an operator-owned revocation/identity
  store. JWKS URL caching defaults to 300 seconds plus up to 3600 seconds of
  stale fallback after refresh failures; key removal is not immediate revocation.
  `maxStaleSeconds: 0` disables fallback, not the normal cache TTL. Token lifetime
  limits do not rotate long-lived API keys or signing secrets.
- **Permissions, isolation, and reuse:** route scopes do not constrain cloud IAM
  or database privileges. Operators must provision separate workload identities,
  environment-specific secrets, least-privilege policies, and rotation schedules.
  `env: "production"` is not an isolation boundary. No cross-application credential
  reuse detection or abandoned-account inventory is provided.
- **Leakage and third parties:** logger redaction and repository secret scanning
  reduce exposure but do not automatically revoke leaked credentials. Dependency
  scanning is not third-party identity monitoring, and this repository's publishing
  safeguards do not configure a consumer's cloud deployment.
- **Human use of workload credentials:** mTLS/SPIFFE SAN allowlists restrict
  accepted identities but do not attest who is using a copied private key. Use a
  workload identity provider for issuance/attestation and a secret manager with
  access auditing; DaloyJS does not implement those services.

## Redaction and origin boundaries

Deep log objects and arrays beyond `maxDepth` are censored in full. Do not log
credentials deliberately or rely on credential-shape heuristics as a complete
data-loss-prevention system. The default cross-origin write guard rejects opaque
`Origin: null` unless a CORS policy allows it; it does not replace `csrf()` for
cookie-authenticated state changes. HTTP message signatures cover only selected
components: body integrity requires verifying the digest and requiring that
digest component to be signed, plus replay policy where the operation needs it.

`Server` and `X-Powered-By` are stripped from every response by default. The
opt-in `poweredBy` option deliberately discloses the framework (a versionless
`X-Powered-By: DaloyJS` unless a string is given) for technology profilers such
as Wappalyzer. Enabling it is an operator decision, not a vulnerability; its
value is validated at construction against header injection and is reported by
`getSecurityPosture().poweredBy`.

## Supported Versions

Security fixes target the latest published minor of the current major line, plus `main`. Older minors are not patched in place: within a major line the upgrade path is always forward to its newest minor.

| Version                                | Supported                                                              |
| -------------------------------------- | ---------------------------------------------------------------------- |
| Latest `1.x` minor                     | Yes — for the period given under [Support lifetime](#support-lifetime) |
| Older `1.x` minors                     | No — upgrade to the latest `1.x`                                       |
| Latest `0.x` minor                     | No — end-of-life since `1.0.0` shipped                                 |
| Pre-release tags (`-beta.N` / `-rc.N`) | No — upgrade to the stable release of that line                        |

**Runtime advisory, 2026-12-17: Node.js 26 before 26.15.1.** CVE-2026-143945 is a memory-corruption flaw in `JSON.parse` in the V8 bundled with Node.js 26 (crash, and remote code execution under some conditions); Node.js 22 and 24 are not affected. It is a flaw in the runtime, and upgrading Node.js to 26.15.1 or later is the only fix. DaloyJS limits what reaches the engine but cannot repair it: request bodies, MCP and A2A messages, WebSocket JSON and pagination cursors are refused past `jsonMaxDepth` (default 50) before `JSON.parse` runs, and from the release after 1.26.1 JWT headers and payloads are refused past 32 levels. A handler that calls `ctx.request.json()` itself, or `JSON.parse` on anything it received, has no such check. The project's CI, release pipeline and template Dockerfiles run Node.js 24.

`1.0.0` shipped on 2026-08-03, so "current major line" now means `1.x`, and the minimum 5-year support period described under [Support lifetime](#support-lifetime) runs from that date. The release candidates `1.0.0-rc.0` … `1.0.0-rc.9` are superseded by `1.0.0` and are not supported.

## Response Target

- Initial acknowledgement: within 3 business days.
- Triage decision: within 7 business days.
- Fix release: as soon as practical, prioritized ahead of normal roadmap work.

### Patch SLA (NIS2 / EU CRA procurement)

Commitments for the **upstream patch** — a new `@daloyjs/core` / `create-daloy` version on npm with a matching GitHub Security Advisory. Timers start once triage confirms the report is in-scope and reproducible. The consumer's own deploy window is the consumer's responsibility.

| Severity (CVSS v3.1)    | Patch released within |
| ----------------------- | --------------------- |
| **Critical** (9.0–10.0) | **48 hours**          |
| **High** (7.0–8.9)      | **7 days**            |
| **Medium** (4.0–6.9)    | **30 days**           |
| **Low** (0.1–3.9)       | **90 days**           |

When a fix slips the SLA, the GitHub Security Advisory carries a visible `slo-breach: …` note explaining why.

See Aikido's ["Your Client Requires NIS2 Vulnerability Patching. Now What?"](https://www.aikido.dev/blog/your-client-requires-nis2-vulnerability-patching-now-what) for the procurement context.

### Evidence per advisory

Every confirmed vulnerability is published as a [GitHub Security Advisory](https://github.com/daloyjs/daloy/security/advisories) (GHSA) with a CVE requested through GitHub's CNA. Each advisory carries:

1. **Discovered** — date the private report landed (or the first internal PR/commit).
2. **Patch available** — published version + npm publish timestamp, bound to the source commit by the npm `--provenance` Sigstore attestation.
3. **Fix deployed** — for the framework, identical to (2); for the consumer, evidenced by their lockfile diff.

Each advisory also lists the CVSS v3.1 vector, the affected version range, the fixed version, and the `pnpm` / `npm` upgrade command. The CycloneDX 1.5 + SPDX 2.3 SBOM shipped with every tarball is the dependency-inventory of record. The daily [`vuln-scan.yml`](.github/workflows/vuln-scan.yml) (`pnpm audit --prod`) is the upstream continuous-monitoring signal.

---

## EU Cyber Resilience Act (CRA) mapping

Regulation [(EU) 2024/2847](https://eur-lex.europa.eu/eli/reg/2024/2847/oj) (the European Commission's [Cyber Resilience Act policy hub](https://digital-strategy.ec.europa.eu/en/policies/cyber-resilience-act)) places binding cybersecurity obligations on the manufacturer of any "product with digital elements" placed on the EU market. Key deadlines:

- **2026-09-11** — mandatory 24-hour reporting of actively exploited vulnerabilities and severe incidents to ENISA and the national CSIRT (Article 14).
- **2027-12-11** — full conformity with Annex I before a product may bear the CE mark (Article 13).

DaloyJS is free OSS under MIT, so Recital 16 / Article 3(18) exempts non-commercial OSS from "manufacturer" liability — but downstream commercial consumers who integrate the framework into a CE-marked product inherit the Annex I obligations. This section is the evidence pack a downstream conformity assessment can quote. See the [Aikido CRA write-up](https://www.aikido.dev/blog/cyber-resilience-act-compliance) for a plain-language summary.

### Annex I, Part I — essential cybersecurity requirements

| CRA requirement                                                         | DaloyJS evidence                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **(1)(a) Delivered without known exploitable vulnerabilities**          | `pnpm audit --audit-level=high` in [`ci.yml`](.github/workflows/ci.yml) + pre-publish `verify` in [`release.yml`](.github/workflows/release.yml); daily [`vuln-scan.yml`](.github/workflows/vuln-scan.yml); `@daloyjs/core` declares **zero** runtime dependencies (`pnpm verify:no-runtime-deps`).                                                                                               |
| **(1)(b) Secure-by-default configuration**                              | Documented in § Threat model. Body cap (1 MiB), `requestTimeoutMs` (30 s), auto `secureHeaders()`, prototype-pollution stripping, real 405, prod 5xx redaction, CRLF/NUL rejection, CORS opt-in. `fetchGuard()` is an opt-in outbound wrapper with default-deny SSRF settings (global `fetch` is not patched). pnpm scaffolds set `ignoreScripts: true` + `minimumReleaseAge: 1440` in `pnpm-workspace.yaml` (mirrored in `_npmrc` for npm and older tooling). |
| **(1)(c) Security updates installable separately from feature updates** | SemVer. Patch releases (`1.x.Y`) carry security and regression fixes and may add opt-in hardening options or tighten an unsafe configuration into a refusal (as 1.5.3 and 1.5.4 did); they do not remove or rename existing public API. |
| **(1)(d) Authentication, identity, access management**                  | First-party `bearerAuth`, `basicAuth`, `jwt()` (`src/jwt.ts` with `kid`-pinned JWKS + optional `isRevoked` hook), signed-cookie `session()`, `timingSafeEqual()`. `pnpm verify:secret-comparisons` refuses short-circuiting comparisons in `src/**`. Middleware runs unconditionally (no internal-header bypass — see Next.js [CVE-2025-29927](https://nvd.nist.gov/vuln/detail/CVE-2025-29927)). |
| **(1)(e) Confidentiality of data in transit**                           | TLS terminated at the operator's edge; `secureHeaders()` ships HSTS (`max-age=31536000; includeSubDomains`). Secrets processed with `timingSafeEqual()`; the logger's `redactRecord()` masks documented secret-shaped fields. At-rest encryption is below the framework layer.                                                                                                                    |
| **(1)(f) Integrity of data, configuration, and code**                   | Standard Schema validation (Zod 4 / Valibot / ArkType / TypeBox) on body / query / params **before** the handler, plus response-body schema on the way out. JSON parser strips `__proto__`/`constructor`/`prototype`. Router rejects `..` / `//`. Webhook HMAC parses only known algorithm prefixes (`sha256=`). Tarballs carry npm `--provenance` Sigstore attestations.                         |
| **(1)(g) Process only data that is adequate and necessary**             | Response schemas validate on the way out. OpenAPI 3.1 lists every documented field. Framework collects no telemetry, no phone-home, no error-reporting endpoint.                                                                                                                                                                                                                                  |
| **(1)(h) Availability + DoS resilience**                                | Body cap, `requestTimeoutMs`, `maxHeaderCount` (header-count flood / HTTP/2-Bomb guard, `431`), Node `requestTimeout` / `headersTimeout` / `maxHeaderSize` / `maxHeadersCount`, `rateLimit()` with optional Redis store, `loadShedding()`, multipart per-field cap. Network-layer DoS is the operator's CDN/WAF.                                                                                  |
| **(1)(i) Minimize impact on other networks**                            | `fetchGuard()` default-denies loopback, RFC1918, link-local (cloud metadata IPs), unique-local, CGNAT, Oracle `192.0.0.0/24`, IANA-reserved, multicast, and non-http(s) schemes. Manual redirect follow re-validates each hop; the IPv4 address embedded in IPv4-mapped, SIIT, IPv4-compatible, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 and Teredo IPv6 addresses is re-checked against the IPv4 policy.                                                                                                                        |
| **(1)(j) Limit attack surfaces**                                        | Tarball ships only `dist/` + `bin/` + `README.md` (`package.json#files`). No template engine, no string-eval, no shell helper, no `child_process` / `vm` / `eval` / `new Function` / remote `import` in `src/**` (`verify:no-remote-exec`); no legacy `Buffer` API (`verify:no-unsafe-buffer`); no in-process JS sandbox with CVEs (`verify:no-vulnerable-sandboxes`).                            |
| **(1)(k) Reduce impact via exploitation mitigations**                   | Prod-mode `detail` redaction on 5xx problem+json. Structured JSON logs with request IDs. Reserved `x-daloy-internal-*` header namespace rejected at the boundary.                                                                                                                                                                                                                                 |
| **(1)(l) Record relevant internal activity**                            | First-party structured logger emits one JSON record per request (method, path, status, duration, request ID). Logging is on by default; operators can substitute pino / bunyan / OpenTelemetry. Request/response bodies are opt-in.                                                                                                                                                               |

### Annex I, Part II — vulnerability-handling requirements

| CRA requirement                                                             | DaloyJS evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **(2)(1) SBOM in a commonly-used machine-readable format**                  | Every published tarball includes `dist/sbom.cdx.json` (CycloneDX 1.5) and `dist/sbom.spdx.json` (SPDX 2.3) — generated by [`scripts/generate-sbom.ts`](scripts/generate-sbom.ts), locked by `pnpm verify:sbom`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **(2)(2) Address vulnerabilities without delay; separate security updates** | CVSS-keyed Patch SLA above. Patch releases (`1.x.Y`) ship security fixes independently of minor / major releases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **(2)(3) Effective and regular testing**                                    | Full test + coverage on Node 24 on every push/PR (`node-version: 24` in [`ci.yml`](.github/workflows/ci.yml) and [`release.yml`](.github/workflows/release.yml); `engines.node` is `^24.0.0` or `>=26.0.0`). `pnpm coverage` enforces 90% lines/functions on tsx; `pnpm coverage:branches` enforces 92% branches on compiled JS. Multi-runtime adapters (Bun, Deno, Workers) are covered by `pnpm verify:runtime-parity-audits`, not a per-runtime test matrix on every PR. The full `verify:*` family runs in `ci.yml` and the publish jobs of `release.yml`. Weekly DAST job ([`dast.yml`](.github/workflows/dast.yml)) runs OWASP ZAP baseline against the bookstore example. |
| **(2)(4) Public disclosure of fixed vulnerabilities**                       | GHSAs with CVSS v3.1 vector, affected range, fixed version, and upgrade command — see § Evidence per advisory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **(2)(5) Coordinated disclosure policy**                                    | This file. Entry point is [`security.txt`](https://daloyjs.dev/.well-known/security.txt). Rotation in [`SECURITY-CONTACTS.md`](SECURITY-CONTACTS.md), tested quarterly.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **(2)(6) Facilitate information sharing about vulnerabilities**             | Private-disclosure form accepts third-party reports about transitive deps. The published SBOM lets reporters identify the exact dep chain.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **(2)(7) Securely distribute updates**                                      | npm over HTTPS + npm `--provenance` Sigstore attestation bound to the `release.yml` workflow run on the Rekor transparency log. Dependabot / Renovate / `pnpm update --latest` deliver patches; the framework does not auto-update at runtime.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **(2)(8) Updates free of charge with advisory messages**                    | All updates are MIT-licensed and free. GHSA carries the advisory message.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### Article 14 — 24-hour reporting

From 2026-09-11, manufacturers must notify ENISA and the national CSIRT within 24 hours of becoming aware of an actively exploited vulnerability or severe incident. For DaloyJS:

1. Confirmed report lands in the private-disclosure inbox.
2. Rotation triages within 3 business days for routine cases; for **actively exploited** reports, triage SLA collapses to best-effort within 24 h.
3. Once active exploitation is confirmed, the maintainer files an early-warning notification via the [ENISA Single Reporting Platform](https://www.enisa.europa.eu/topics/cra) within the 24-hour window.
4. Follow-up within 72 hours adds CVSS, scope of impact, and planned remediation per the Patch SLA.
5. GHSA and ENISA notification ID are cross-linked.

This is the maintainer's upstream commitment. Downstream commercial consumers remain responsible for Article 14 notifications about _their_ product.

### Support lifetime

CRA Article 13(8) requires a "support period" reflecting expected product lifetime, with **5 years** as the regulatory floor for most consumer products.

DaloyJS commits to a **minimum 5-year security-update support period** for every major release line starting with `1.0`, measured from that line's first stable release. The clock starts at that line's `x.0.0` and resets on every subsequent major.

| Release line | First stable release | Security-supported until (minimum) |
| ------------ | -------------------- | ---------------------------------- |
| `1.x`        | 2026-08-03 (`1.0.0`) | **2031-08-03**                     |
| `0.x`        | —                    | End-of-life; superseded by `1.0.0` |

The `0.x` line reached end-of-life when `1.0.0` shipped. Upgrade to `1.x` to stay inside a supported window. These dates are mirrored on [`/docs/security/compliance`](https://daloyjs.dev/docs/security/compliance).

---

## Scope

Security reports are especially useful for:

- Request parsing, body limits, content-type bypasses.
- Prototype pollution, unsafe JSON.
- Header injection, response splitting.
- Path traversal, router confusion.
- Authentication, timing, CORS, rate limit, secure-header middleware.
- Adapter-specific behavior changing security guarantees across runtimes.

Please do not run destructive tests against systems you do not own.

---

## Threat model

DaloyJS is designed for the threat model of an **internet-facing HTTP API on a trusted runtime** (Node, Bun, Deno, or a managed serverless edge). The framework assumes the runtime is not actively malicious; the network and every HTTP client (browser, mobile, CLI, attacker) are untrusted.

### Trust boundaries

```
[ Untrusted client ] --HTTPS--> [ Trusted reverse proxy / edge ]
          |
          v
        [ DaloyJS App.fetch ]   <- request/header sanitization,
          |                       body-size cap, timeouts, problem+json
          v
        [ User handlers ]
          |
          v
        [ Trusted data store ]   <- caller's responsibility
```

### In scope: request-path classes the framework defends

Each subsection names the class, a one-line description, the framework primitive that defends it, and where the regression tests live.

#### Stored-response authorization and capture limits

`responseCache()` and `idempotency()` check the scopes aggregated from all
`requireScopes()` hooks before replaying a response. Missing or revoked scopes
defer to the normal authorization chain without reserving or capturing data.
Custom resource-authorization hooks must still run before replay middleware;
the framework cannot infer application ownership rules. From 1.11.0 a
`beforeHandle` hook stamped with `markAuthHook()` (or composed with `some()`)
is moved ahead of a replay registered before it, with `app.use()` and inside
`every()`; unmarked hooks keep registration order. `idempotency()` also
partitions keys by the `tenancy()`-resolved tenant and refuses to boot in
production when mounted ahead of `tenancy()`. Regression tests:
`tests/red-team-attacks-19.test.ts`.

`httpSignatureAuth()` runs in `preBody`, so stored-response hooks cannot skip
signature verification. Explicit optional authentication remains optional.
Applications must still partition private stored responses by the authenticated
principal and verify signed Content-Digest headers against the received body.
Cookie-authenticated idempotency requests with absent or empty Authorization
must use the existing explicit scoping policy. The in-memory store applies its
entry cap to late completions too; eviction does not guarantee exactly-once work.

Response cache, idempotency and compression byte caps are enforced while
reading the capture clone, not after an unbounded `arrayBuffer()` call. Capture
stops when the cap is crossed without waiting for the unread client branch's
cancellation. The original response remains readable. This bounds retained
capture data, not producer allocations or the duration of a stream that stalls
below the byte cap; retain request timeouts and upstream resource limits.

#### Imported JWT key policy and JWKS transport

JWT CryptoKey inputs must match the declared JOSE algorithm's family, hash and
curve. The 32-byte HMAC minimum and 2048-bit RSA modulus floor apply to imported
keys as well as raw material. Nonextractable keys are checked through metadata,
not exported. This prevents weak or mismatched application-supplied keys from
silently defeating the verifier's stated algorithm policy.

From 1.5.4, `jwk()` and `createJwtVerifier()` refuse to construct in production without an `audience`, unless `allowAnyAudience: true` is passed (meant for a single-tenant private identity provider). Without an audience check, a token minted for another API of the same issuer is accepted.

JWKS URL fetches use `redirect: "error"`; configure the final HTTPS endpoint
directly. A redirect cannot install a replacement key set or downgrade to
plaintext transport. Failed refreshes retain only previously trusted keys
within the configured stale-key grace period. Custom fetch implementations
must honor the redirect policy. From 1.11.0 a failed refresh starts a
cooldown of `min(fetchTtlSeconds, 10)` seconds before the next attempt, so an
IdP outage cannot turn every request into an outbound fetch, and JWKS bodies
over 1 MiB are refused.

`rateLimit()` and `loginThrottle()` configured without their own trust
options follow the App's `behindProxy` posture (via `resolveClientIp`), so
behind a proxy, and on peer-less edge adapters, each client gets its own
bucket instead of sharing the proxy's. Explicit limiter options win, and
`trustProxyHeaders: false` opts out. Regression tests:
`tests/rate-limit-behind-proxy.test.ts`.

`jwk()` binds each verification to the key set its own JWKS load returned;
there is no shared "current key set" that a concurrent request could
overwrite, so a per-tenant resolver can never verify tenant A's request with
tenant B's keys. Imported keys are cached by algorithm plus full JWK content
(bounded LRU), never by `kid`, so a same-`kid` rotation re-imports and every
WebCrypto usage check still runs for new material. Regression tests:
`tests/jwk-key-import-cache.test.ts`.

HTTP message signature keys enforce the corresponding family/hash/curve and
HMAC/RSA floors too. Invalid imported keys produce `invalid_key` during verification.
Nonce replay callbacks run only after cryptographic verification; applications
must make their nonce check-and-record operation atomic across instances.

#### Outbound retry resource handling

`resilientFetch()` and webhook delivery cancel intermediate response bodies
before retry backoff without waiting for stalled producers. Final responses
remain caller-owned and must be consumed or cancelled by the application.
Caller aborts, including custom reasons, do not trip the fetch circuit breaker.
Per-attempt timeouts cover obtaining response headers, not complete body reads;
callers must bound response consumption separately.

#### Client-certificate identity parsing

Node peer-certificate SAN parsing preserves commas and escaped quotes inside
JSON-quoted values. Text embedded in one URI SAN cannot manufacture a separate
DNS identity for `allowSANs`. Malformed quoted SAN lists provide no identities.
Quote-free lists use a fast path with the same identity-separator validation.
An explicitly empty `allowFingerprints` list denies every certificate; omitting
the option skips only fingerprint restrictions. Chain verification, validity,
other configured allowlists, and custom verification remain enforced.
The TLS terminator must still validate the certificate chain; forwarded
certificate headers require a trusted proxy that strips caller-supplied values.
From 1.11.0 Envoy XFCC parsing honors `\"` escapes inside quoted values, so a
certificate Subject cannot smuggle a top-level `DNS=` / `URI=` SAN, and a
malformed XFCC header (unbalanced or stray quotes, a pair without `=`)
provides no identity.
From 1.20.0 forwarded subject and issuer DNs (XFCC and structured header
modes) are parsed per RFC 4514: an escaped separator such as `OU=x\,CN=admin`
cannot create a CN, XFCC unquoting keeps the RFC 4514 escapes, and a DN with
more than one CN, a hex-encoded CN, or any malformed escape yields no CN, so
`allowSubjectCNs` / `allowIssuerCNs` fail closed. A typed `allowSANs` entry
(`URI:…`, `DNS:…`) matches only an identical SAN.

#### Body-size DoS + structural DoS

Streamed body read with hard cap (default 1 MiB); `Content-Length` rejected pre-read when oversize. Core-enforced. From 1.5.4 the cap applies to every route, including handlers that read `ctx.request` directly (`text()`, `json()`, `arrayBuffer()`, `formData()`, the `body` stream, `clone()`), answering `413`; before 1.5.4 only routes with a request-body schema were capped. From 1.20.0 the cap is installed before any user hook can read the body, so `onRequest` hooks and `preBody` hooks on schema routes are bounded too, and a declared `Content-Length: 0` no longer skips the cap when a body is actually present.

From 1.5.4, `bodyLimitBytes`, `requestTimeoutMs`, `maxHeaderCount`, `jsonMaxKeys` and `jsonMaxDepth` must be finite non-negative integers, checked at construction in every environment (`NaN`, `Infinity`, negatives, non-integers and strings throw; an explicit `undefined` uses the default). `Number(process.env.UNSET)` is `NaN`, which previously disabled a limit silently. `rateLimit()` likewise refuses a `windowMs` that is not a positive integer or a `max` that is not a non-negative integer (`max: 0` still refuses every request).

In addition, `jsonMaxKeys` (default 10 000 total object keys across the parsed tree) and `jsonMaxDepth` (default 50) bound "hash flood" wide objects and deeply nested structures even when they fit inside the byte limit. `safeJsonParseLimited` enforces both with a single allocation-free pre-parse scan of the raw text (object keys counted via structural `:` delimiters, depth via `{`/`[` balance), so an oversized structure is rejected in bounded time **before** it is parsed into memory. Applied to JSON bodies, MCP envelopes, CSP reports, and pagination cursors. Can be raised per `App()` or disabled (0). See `getSecurityPosture()`.

#### Prototype pollution via JSON

`safeJsonParse` (and the limited variant) strips `__proto__` / `constructor` / `prototype` via reviver on every parsed body. JWT verification applies the same reviver to header + payload so polluted keys cannot ride into user code via `Object.assign` / spread on the returned claims. See [Aikido's write-up](https://www.aikido.dev/blog/prevent-prototype-pollution).

#### Parameter-binding RCE (Spring4Shell-class)

The three non-JSON parsers in [`src/app.ts`](src/app.ts) (`queryToObject`, urlencoded, multipart) funnel keys through `isForbiddenObjectKey` and drop `__proto__` / `constructor` / `prototype` before assignment. Tested in [`tests/security.test.ts`](tests/security.test.ts).

#### Header / response splitting

Core `sanitizeHeaderName` / `sanitizeHeaderValue` reject CRLF + NUL.

#### HTTP request smuggling / desync

Core rejects duplicate singleton framing headers (`Host`, `Content-Length`, `Transfer-Encoding`) before user hooks run. Regression in [`tests/logger-redaction-and-header-smuggling.test.ts`](tests/logger-redaction-and-header-smuggling.test.ts).

#### Path traversal

Router rejects `..` and `//` before walking.

#### Auth/router path-matching mismatch

Router is case-sensitive, performs no URL rewrites. The `except()` matcher consumes the same `url.pathname` the router sees (no double-decode, no case folding). That agreement is enforced at the adapter boundary: the Node adapter canonicalizes any request-target WHATWG parsing would rewrite (`%2e%2e`, `.%2e`, `\`, `.` segments) and the Node and Lambda adapters refuse with 400 a `Host` / trusted `X-Forwarded-Host` that is not a plain `host[:port]` (a Host such as `h\health?` used to move the WHATWG pathname away from the routed path). Router params and wildcards never bind a `.` / `..` segment, raw or percent-encoded, nor a decoded value that hides a `.` / `..` component behind an encoded separator (`..%2F`, `..%5C`) or carries a control character (`%00`, `%0A`). A capture that decodes `%2F` / `%5C` is a `404` unless the route opts in with `allowEncodedSlash` (WebSocket routes have no opt-in). `except()` ignores trailing slashes exactly as the router does and its `*` needs a non-empty segment, so `except("/docs/*")` can never exempt the `/docs` route that `/docs/` dispatches to (fixed in 1.5.1). Round 12 of the red-team suite fuzzes this agreement with fast-check. Regressions in [`tests/node-adapter.test.ts`](tests/node-adapter.test.ts) and [`tests/router.test.ts`](tests/router.test.ts) use raw sockets, because `fetch()` normalizes these paths on the client. Regression against Qinglong [CVE-2026-3965 / CVE-2026-4047](https://snyk.io/blog/qinglong-task-scheduler-rce-vulnerabilities/) in [`tests/path-auth-bypass-regression.test.ts`](tests/path-auth-bypass-regression.test.ts).

#### Internal-header middleware bypass (Next.js [CVE-2025-29927](https://nvd.nist.gov/vuln/detail/CVE-2025-29927) class)

`dispatch()` runs `onRequest` / `beforeHandle` / route middleware **unconditionally**. The `internal: true` route flag is code-only (reachable via `app.inject()`, returns 404 via `app.fetch()`). The framework reserves the `x-daloy-internal-*` / `x-daloyjs-internal-*` namespace and rejects any request that carries one with 400 problem+json. Regression in [`tests/reserved-internal-headers.test.ts`](tests/reserved-internal-headers.test.ts).

#### Method confusion

Real **405** with `Allow` header.

#### Slow handlers / runaway loops

`requestTimeoutMs` (30 s default) answers `408` and aborts `ctx.request.signal`. From 1.5.4 it covers the `preBody`, `beforeHandle` and `afterHandle` hooks, the request-body read, and the handler, measured from the first asynchronous step; before 1.5.4 it covered the handler only. Node adapter sets `requestTimeout` + `headersTimeout` + `maxHeaderSize`.

Through 1.26.0 the Node adapter's small-body fast path (declared `Content-Length` up to `bufferedBodyMaxBytes`, 256 KiB by default) read the whole body before the app ran, so a client that declared a body and stalled was outside `requestTimeoutMs` and ahead of `preBody` authentication until `connectionTimeoutMs` (30 s). In later releases a body still incomplete after 500 ms is handed to the streaming path, where `preBody` hooks run first and `requestTimeoutMs` covers the read, and a response sent before the body has fully arrived closes the connection (`Connection: close`) instead of draining the upload. In 1.26.1 that close was immediate, which resets a connection that still has request bytes unread and can cost an uploading client the `401`/`413` it was sent; later releases do a lingering close (send side closed after the flush, incoming bytes discarded for up to 1 s, then destroyed) and never run a request pipelined behind it. Bytes received in the first 500 ms are still buffered before any hook runs; set `serve({ bufferedBodyMaxBytes: 0 })` to stream every body.

Through 1.26.1 nothing bounded the total held in those pre-authentication buffers: 4,000 unauthenticated connections each sending a 64 KiB body got a 256 MB container OOM-killed, directly or through a proxy that streams request bodies (a proxy that buffers them, such as nginx with its defaults, shielded the app). In later releases `serve({ bufferedBodyBudgetBytes })` (default 32 MiB) caps the declared bytes being pre-buffered across all connections; a request over the budget is dispatched immediately and its body is not read from the socket until the app asks for it, so an early `401` leaves it unread. This bounds what the adapter buffers, not the per-socket cost of the connections themselves: set `serve({ maxConnections })` for the container's size, since enough simultaneous uploads exhaust memory on a plain `node:http` server as well.

Also through 1.26.0, the in-memory stores of `rateLimit()`, `loginThrottle()` and `autoBan()` rescanned every entry on each new key, request or write once they held more than 10,000 entries, so a client able to create many distinct keys in one window (for example by rotating source addresses) could slow the process sharply. The sweep is now amortised constant time. Through 1.26.1 a request whose deadline answered `408` mid-upload also kept its in-flight count and any `concurrencyLimit()` slot for ten times `requestTimeoutMs` after its connection had closed, which let one slow upload hold a slot for minutes; the slot is now released when the connection closes. Shutdown on Node and Deno is bounded by `shutdownTimeoutMs`: a client holding a half-sent request can no longer keep a terminating process alive until it is killed. Through 1.26.1 the in-memory rate-limit store also returned its live counter, which the limiter read after an `await`: requests processed in the same tick all saw the final count, so a burst could be admitted below the limit (never above it). Each hit now gets its own snapshot. From the same release a `rateLimit()` or `idempotency()` store that throws (a fail-closed Redis store during an outage, for instance) answers `503` with `cache-control: no-store` instead of `500`, and the handler does not run. The in-memory stores are still unbounded in the number of live keys within a window; use a shared store (`redisRateLimitStore()`) or an upstream limiter where key cardinality is attacker-controlled.

#### HTTP/2 Rapid Reset DDoS ([CVE-2023-44487](https://nvd.nist.gov/vuln/detail/CVE-2023-44487))

Not exploitable against `@daloyjs/core`: the framework never speaks HTTP/2 at its layer. The Node adapter uses `node:http` (HTTP/1.1) only; Bun/Deno adapters delegate to runtimes that shipped the upstream mitigation. `engines.node` is pinned `>=24.0.0` and `pnpm verify:runtime-eol` refuses EOL Node majors. Network-layer DDoS absorption is the operator's CDN/WAF.

#### HTTP/2 Bomb — HPACK header-count amplification ([Calif, 2026](https://blog.calif.io/p/codex-discovered-a-hidden-http2-bomb))

The "HTTP/2 Bomb" amplifies through **per-header server-side bookkeeping** (header _count_), not header _size_, then pins the allocation open with a Slowloris-style zero-byte flow-control window — so the classic "cap total decoded header bytes" defense never fires. The vulnerable layer is the **HTTP/2 + HPACK decoder** in the runtime/proxy (NGINX, Apache, IIS, Envoy, Cloudflare, or `node:http2`), not the framework's web-standard request pipeline. Two layers of defence:

- **Application tier (portable, every runtime):** `maxHeaderCount` (default **100**) rejects any request carrying more than that many distinct header fields with `431 Request Header Fields Too Large` before routing. The Node adapter additionally sets `server.maxHeadersCount` (default **100**) so a flood is dropped by the HTTP parser before it becomes a `Request`. `daloy doctor` warns when the cap is disabled or raised above 1000.
- **Runtime / proxy tier (operator):** when something upstream terminates HTTP/2, apply the vendor fix — **NGINX ≥ 1.29.8** (`max_headers`, default 1000) or `http2 off;`; **Apache `mod_http2` ≥ 2.0.41** or `Protocols http/1.1`; edge platforms (Cloudflare, Vercel) mitigate at their tier. The framework's count cap is defence-in-depth; it cannot undo native HPACK session-memory pinning that happens before the request reaches the runtime.

#### ReDoS — catastrophic backtracking

Four layers: (a) no user-supplied regex meets user-supplied input in core; the only `new RegExp(...)` is in [`src/combine.ts`](src/combine.ts) and translates `*` / `**` linearly. (b) Input is bounded by `bodyLimitBytes`. (c) `requestTimeoutMs` is a wall-clock backstop. (d) `pnpm verify:no-redos-patterns` walks `src/**`, extracts every regex literal (slash + `new RegExp("…")`), and refuses nested unbounded quantifiers or overlapping alternation under unbounded quantifier. Opt-in `// daloy-allow-redos: <reason>` marker. See [Snyk's write-up](https://snyk.io/blog/timing-out-synchronous-functions-with-regex/). For user-supplied regex, use [RE2](https://github.com/google/re2) or `vm.runInContext({ timeout })`.

#### 5xx info disclosure

5xx problem+json `detail` (the thrown error's message) is redacted unless the environment is positively development or test: `env: "development" | "test"`, or no `env` option and `NODE_ENV` set to `development` / `test`. An unset, empty, unknown, or unreadable `NODE_ENV` redacts, and `production: false` alone does not reveal it, so edge deployments with no `NODE_ENV` never send exception messages to clients (previously an unset environment counted as development). The stack trace is never sent in any mode.

#### CRLF in user-controlled headers

All built-in middleware emitting headers from config (`basicAuth` realm, `csrf` cookie name, etc.) reject CRLF at construction time.

#### Log injection via attacker-controlled strings

`createLogger` is the article's three recommendations by default ([Snyk write-up](https://snyk.io/blog/prevent-log-injection-vulnerability-javascript-node-js/)): structured JSON output (`JSON.stringify` escapes every control byte U+0000..U+001F including CR/LF/NUL/ESC), key-based redaction (`DEFAULT_REDACT_KEYS`, JWT-shaped strings, opaque provider tokens), and a logging library instead of `console.log`. Regression in [`tests/logger-redaction-and-header-smuggling.test.ts`](tests/logger-redaction-and-header-smuggling.test.ts). Apps that pipe raw user input directly to `console.log` opt out of this defense.

#### Credential timing attacks

`timingSafeEqual()` plus `basicAuth()` verifier hooks for constant-time checks. `pnpm verify:secret-comparisons` rejects `===`, `!==`, `==`, `!=`, `.startsWith()`, `.endsWith()`, `.includes()`, `.indexOf()`, `.localeCompare()` against any header-derived value in `src/`. See [Snyk's Node.js timing-attack write-up](https://snyk.io/blog/node-js-timing-attack-ccc-ctf/).

#### Cross-origin forgery (CSRF)

`csrf()` ships two strategies: double-submit cookie (default) and Fetch-Metadata (`Sec-Fetch-Site`-based, tokenless). See [docs](https://daloyjs.dev/docs/security/csrf).

`cors()` throws, in every environment, for `origin: "*"` with `credentials: true`. From 1.5.4 it also refuses `credentials: true` with an origin predicate or list that allows every origin (detected by probing a canary origin) or allows `"null"`.

#### Cross-Site WebSocket Hijacking (CSWSH)

`app.ws()` refuses-at-registration in production unless `allowedOrigins` is set (`"same-origin"`, allowlist, or predicate) or `acknowledgeCrossOriginUpgrade: true`. The Origin check runs **before** `beforeUpgrade`. Closes the Storybook [CVE-2026-27148](https://www.aikido.dev/blog/storybooks-websockets-attack) class.

#### WebSocket trust boundary

The runtime adapter handles the RFC 6455 upgrade before the HTTP pipeline, so app-level hooks (`app.use`, `rateLimit`, auth hooks, WAF, IP restriction) do **not** run on an upgrade. Each route carries its own controls: the Origin policy above, `beforeUpgrade` (required in production, or `acknowledgeUnauthenticated: true`) for auth and `wsRateLimit()`, and payload / idle / backpressure limits. From 1.6.0, a route's `request.body` schema is enforced on every inbound message: text is parsed with `safeJsonParseLimited` (prototype-pollution keys stripped, key count and depth bounded) and validated; failures close with `1007`, binary frames with `1003`, and the handler never sees them. Close reasons are fixed strings, so validator details never reach the peer. `meta.receive` / `meta.send` stay documentation only. Mounting `/asyncapi` in production logs `asyncapi.public_in_production`. Regressions in [`tests/websocket-message-validation.test.ts`](tests/websocket-message-validation.test.ts).

#### Scripted carding / card-testing

Three primitives close the script-driven half end-to-end:

- `csrf({ strategy: "fetch-metadata" })` rejects server-side bots without `Sec-Fetch-Site` and falls back to an Origin/Referer allowlist.
- `rateLimit({ key, windowMs, max })` per-IP / per-account / per-card-bin caps the velocity carding kits need.
- `loadShedding()` caps concurrent in-flight checkout work.

CAPTCHA, ML fraud scoring, PSP-specific velocity rules, and AVS heuristics are the application's responsibility. See the Socket [`disgrasya` write-up](https://socket.dev/blog/malicious-pypi-package-targets-woocommerce-stores-with-automated-carding-attacks) and [WooCommerce's prevention guide](https://woocommerce.com/document/woopayments/fraud-and-disputes/card-testing/).

#### Clickjacking / MIME sniffing / cross-origin leakage

`secureHeaders()` ships CSP nonce + Trusted Types, HSTS, COOP, CORP, `X-Frame-Options`, `X-Content-Type-Options`, Permissions-Policy.

#### ClickFix social-engineering (clipboard-stuffing)

The Ghost CMS [CVE-2026-26980](https://nvd.nist.gov/vuln/detail/CVE-2026-26980) campaign (May 2026, 700+ domains including Harvard, Oxford, DuckDuckGo) chained pre-auth SQLi → stolen admin API keys → injected `<script>` that overlaid a fake Cloudflare "verify you are human" iframe and silently called `navigator.clipboard.writeText()` to stuff a PowerShell one-liner into the victim's clipboard. `secureHeaders()` now ships `clipboard-write=()` in the default Permissions-Policy so a Daloy-served HTML surface refuses the clipboard write at the browser layer even if attacker JS slips past CSP. Override `permissionsPolicy:` if your page legitimately needs "Copy" buttons.

#### Malicious image uploads / ImageTragick ([CVE-2016-3714](https://www.cve.org/CVERecord?id=CVE-2016-3714)) class

`fileField()` validates magic bytes against declared MIME and, when `magicBytes` is enabled, refuses scriptable image formats (SVG, MVG, MSL, PostScript, EPS) by default. Opt back in with `rejectScriptableImages: false` only when the renderer is sandboxed. See [Snyk's ImageMagick write-up](https://snyk.io/blog/safe-imagemagick-for-node/).

#### Uninitialized-memory leaks via legacy `Buffer` API

`pnpm verify:no-unsafe-buffer` refuses `new Buffer(...)` and `Buffer.allocUnsafe*(...)` in `src/`. Adapter and binary paths use `Uint8Array` or `Buffer.alloc(size)`. See [Snyk's write-up](https://snyk.io/blog/exploiting-buffer/).

#### Weak cryptographic randomness (`Math.random()` for tokens)

`pnpm verify:no-weak-random` refuses `Math.random()` in `src/**` without an inline `// daloy-allow-weak-random: <reason>` marker. `randomId()` in [`src/security.ts`](src/security.ts) prefers `crypto.randomUUID()` and falls back to `crypto.getRandomValues()`. Combined with `verify:secret-comparisons` and the `timingSafeEqual()` / `hashing.ts` (scrypt) primitives.

#### Known-vulnerable in-process JavaScript sandboxes

`vm2` sandbox-escape class ([CVE-2026-26956](https://github.com/patriksimek/vm2/security/advisories/GHSA-ffh4-j6h5-pg66), [Socket](https://socket.dev/blog/free-certified-patches-for-critical-vm2-sandbox-escape)): `pnpm verify:no-vulnerable-sandboxes` refuses `vm2`, `vm2-sandbox-escape`, `safe-eval`, `notevil`, `static-eval`, `eval-sandbox` as direct deps or in the lockfile. For untrusted code use real isolation (separate process, container, fresh `isolated-vm` isolate).

#### Trusted-proxy header spoofing

`rateLimit({ trustProxyHeaders })` and `requestId({ trustIncoming })` default OFF. Key generators must be explicit. In production, a request carrying `X-Forwarded-*`, `X-Real-IP`, `CF-Connecting-IP`, `Fly-Client-IP` or `True-Client-IP` gets a `500` until `behindProxy` is set (a per-request check, not a boot refusal). From 1.5.4, `behindProxy: { cidrs }` and the guards' `trustedProxies` refuse a `/0` range (`0.0.0.0/0`, `::/0`), which would trust every peer.

#### Server-side template injection (SSTI)

Core ships **no** template engine and **no** string-eval rendering. The only HTML emitted by core is the optional API-docs page; values are HTML-escaped in [`src/docs.ts`](src/docs.ts) and tested against `<script>` / quote-break payloads in [`tests/docs-logger-adapters.test.ts`](tests/docs-logger-adapters.test.ts). The Thymeleaf / [CVE-2026-40478](https://snyk.io/blog/thymeleaf-injection/) class requires a template engine; that surface does not exist in core.

#### Log4Shell-class expression injection

Requires both an expanding logger (`${jndi:…}`) and a runtime classloader. Neither exists in core. `createLogger` is a pure JSON sink — no `util.format`, no template compiler, no JNDI/env/sys lookup, no string-eval over message or field values. An attacker-planted `${jndi:ldap://…}` in `User-Agent` that user code logs is serialized verbatim. `verify:no-remote-exec` ensures there is no equivalent of Java's network classloader anywhere in `src/**`. Tested in [`tests/logger-redaction-and-header-smuggling.test.ts`](tests/logger-redaction-and-header-smuggling.test.ts).

#### OWASP API Security Top 10 (2023)

DaloyJS ships first-party middleware for the surface the "API security tools" market bolts on at runtime. See the [docs page](website/app/docs/security/owasp-api-top-10/page.tsx) for the per-item mapping. Headlines:

- **API1 BOLA / API3 BOPLA / API5 Function-level auth** — typed `params` from the request schema, header/certificate authentication in `preBody` before upload I/O, validated-input authorization in `beforeHandle`, and response-body schemas on the way out. Raw handler responses and successful raw `preBody` / `beforeHandle` short-circuits fail closed unless the route explicitly declares `acknowledgeNoResponseBodySchema: true`; ordinary `4xx`/`5xx` hook denials remain available without an opt-out, and method shorthands have no two-argument contract bypass.
- **API2 Broken Authentication** — `bearerAuth`, `basicAuth`, `jwt()`, signed-cookie `session()`, `timingSafeEqual()`. Header/certificate auth rejects in `preBody`; a preceding `rateLimit()` / `loginThrottle()` still counts failed credentials before returning `401`/`429`, without reading the upload. Production-mode `csrf({ strategy: "fetch-metadata" })`.
- **API4 Unrestricted Resource Consumption** — body cap, request timeout, `rateLimit()` + Redis store, `loadShedding()`, response `compression()`, multipart per-field cap.
- **API6 Sensitive Business Flows** — `rateLimit({ key })` per-account / per-card-bin + Fetch-Metadata `csrf()`.
- **API7 SSRF** — `fetchGuard()`. See the SSRF entries below.
- **API8 Misconfiguration** — `secureHeaders()`, CORS opt-in, prod 5xx redaction, default body cap + timeout, hardened `.npmrc`.
- **API9 Improper Inventory** — OpenAPI 3.1 from the same route contract (`app.get()`/`app.route()`); `pnpm gen` emits Hey API; `app.introspect()` is public.
- **API10 Unsafe API Consumption** — outbound calls through `fetchGuard()`; JWT verifier applies the prototype-pollution reviver to attacker-controlled claims.

#### MCP per-method authorization

`mcpRoutes(path, handler, { methodAuth: { discovery, call } })` lets discovery methods (`server/discover`, `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`) use a different credential than everything else. It authorizes on the `Mcp-Method` header before the body is read, so its safety rests on these properties, each covered by tests in `tests/mcp-method-auth.test.ts`:

- **Header/body confusion**: `createMcpHandler()` rejects a request whose `Mcp-Method` disagrees with the JSON-RPC body (`400`, `-32020`) in both protocol eras, so a discovery credential cannot send `Mcp-Method: tools/list` with a `tools/call` body. `methodAuth` refuses, at construction, any handler not built by `createMcpHandler()`; membership is tracked in a module-private `WeakSet`, so a custom handler cannot claim it.
- **Fail closed**: a missing header, or any value that is not an exact discovery method name, gets the `call` credential. `discoveryMethods` cannot include `tools/call`, `resources/read`, or `prompts/get`.
- **No silent scoping of other middleware**: both bundles must be authentication hooks, optionally composed with `some()` / `every()` / `requireScopes()`; a bundle carrying `rateLimit()` or any non-gate phase (own or inherited) throws (such middleware belongs in the `mcpRoutes()` `hooks` option, which runs first). An auth hook in `hooks` alongside `methodAuth` also throws, since it would gate discovery too. Production-only refusals of either bundle (for example `jwk()` without an audience) still run at registration.
- **Replays respect the selected scopes**: the combined `preBody` records the selected bundle's `requireScopes()` scopes on `ctx.state` before any `beforeHandle` runs, so `responseCache()` / `idempotency()` never replay a `tools/call` result to a caller lacking the call scopes, even under a coarse shared idempotency namespace. It deliberately does not advertise a route-wide scope marker, which would make discovery require the call scopes too. Both properties have regression tests, and the replay test was mutation-checked (it fails when the seeding is removed).
- **Notifications**: a JSON-RPC notification (no `id`) is acknowledged with `202` and never dispatched or header-checked, so a discovery credential reaching that path can trigger nothing. A comment at that branch records the invariant; dispatching notifications later must add the header check first.
- **Opt-in**: the default stays one credential for every method, because a tool list may be filtered per user. `discovery: "public"` publishes tool names and schemas and is documented as such.

#### Agent-to-agent (A2A) endpoints

`@daloyjs/core/a2a` exposes a service to peer agents, so its Agent Card is a capability grant and its JSON-RPC route is a remote-control surface. Defenses:

- **Unauthenticated agent endpoint**: `a2aRoutes()` stamps the JSON-RPC `POST` route and a production `secureDefaults` App refuses to boot without an auth hook covering it (opt-out `{ public: true }`). A non-public mount also requires the card to declare `securitySchemes`. Only the card route is public, because discovery must work before a peer has credentials.
- **Task IDOR**: every task-store call is scoped by `taskOwner`. A task belonging to another caller answers `-32001 TaskNotFound` (existence is not revealed), and an unresolved owner is refused with `401` rather than falling into a shared bucket. `memoryTaskStore()` keys entries by a JSON-encoded `(owner, id)` pair so no owner string can forge a delimiter collision, and deep-copies tasks so handlers cannot mutate stored state by reference. Task and message ids are generated with Web Crypto.
- **Dishonest capabilities**: `streaming`, `pushNotifications`, and `extendedAgentCard` are derived, not user-settable, and their methods return the spec errors, so a card can never invite peers to call something that is not implemented.
- **Transport downgrade and card leaks**: in production, registration throws if the card URL is not `https:` on a non-loopback host. Card URLs with embedded credentials are refused at construction.
- **Envelope and part abuse**: the same body cap (256 KiB default), strict UTF-8, `safeJsonParseLimited` (prototype-key stripping, key and depth bounds), batch rejection, and DNS-rebinding `Origin` check as MCP (shared `origin-allowlist.ts`). Parts must carry exactly one of `text` / `raw` / `url` / `data`, `raw` must be base64, and `url` parts must be `http(s)` without credentials. DaloyJS never fetches `url` parts; handlers that do must use `fetchGuard()`.
- **Calling other agents (`createA2aClient`)**: the Agent Card is written by the remote party, so it is fetched without credentials and the JSON-RPC URL it names must share the card's origin (or be in `allowedOrigins`); otherwise the client refuses before sending a single header. The default transport is `fetchGuard()`, `https:` is required (loopback excepted), redirects are never followed, responses are size-capped, parsed with `safeJsonParseLimited`, and must carry the request's JSON-RPC id. Trace propagation is opt-in and never forwards `baggage`. Tests: `tests/a2a-client.test.ts`.
- **Error leakage**: unexpected handler throws become `-32603 Internal error` with no detail unless `NODE_ENV` is `development`/`test`, and never on an App resolved to production unless `exposeInternalErrors` is set explicitly.

Tests: `tests/a2a.test.ts` (boot guard, owner scoping, fail-closed owner, envelope and part validation, prototype-pollution stripping, origin checks, production redaction and HTTPS enforcement).

### In scope: outbound request classes (SSRF)

#### Cloud metadata SSRF (Capital One 2019, Pandoc [CVE-2025-51591](https://www.aikido.dev/blog/top-cloud-security-vulnerabilities))

`fetchGuard()` default-denies AWS/Azure/DO `169.254.169.254`, GCP `metadata.google.internal`, Alibaba `100.100.100.200`, Oracle `192.0.0.192`, loopback, RFC1918, link-local, unique-local, CGNAT, IANA-reserved, multicast, and non-http(s) schemes. Redirects follow manually with re-validation at every hop; the IPv4 address embedded in IPv4-mapped, SIIT, IPv4-compatible, NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), 6to4 and Teredo IPv6 addresses is re-checked against the IPv4 policy. An operator-chosen NAT64 prefix cannot be detected; add it to `denyAddresses`. Regression in [`tests/fetch-guard.test.ts`](tests/fetch-guard.test.ts). IMDSv2-only is still required on the underlying compute (operator concern).

#### Cross-origin redirect credentials

`fetchGuard()` strips `Authorization`, `Cookie`, `Proxy-Authorization`, and an
explicit `Host` header before following a redirect to a different origin
(scheme, hostname, or port). Same-origin redirects retain these headers. Once
stripped, credentials are not restored if a later hop returns to the original
origin. Destination validation still runs at every hop, independently of this
credential boundary. Regression coverage includes both the Node DNS-pinned
transport and standard fetch over real loopback sockets in
[`tests/fetch-guard.test.ts`](tests/fetch-guard.test.ts).

Custom secret headers such as `X-API-Key` are application-defined and are not
automatically stripped. For those requests, use `redirect: "error"` or
`redirect: "manual"` and explicitly authorize any next destination. An outbound
request body can also contain secrets; header stripping is not a body-redaction
policy. Do not send credentials or sensitive bodies to caller-selected URLs.

### Red-team verification (adversarial test suite)

The in-scope classes above are not merely asserted by unit tests — they are continuously **attacked**. A thirteen-wave red-team suite plays the external assessor against the framework inside the test harness, organized around the [Doyensec Web Application & API methodology](https://www.doyensec.com/services/web-applications-and-apis.html) (the OWASP WSTG categories Doyensec co-authors). In every wave the **secure outcome is the passing outcome**, so a regression that re-opens a defense turns the suite red. Run the waves on their own with `pnpm test:red-team` — wired as a dedicated gate in [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

| Wave | Focus                                                                                                                                                                                                           | File                                                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 1    | Core controls — prototype pollution, DoS, smuggling, JWT, SSRF, open-redirect, NoSQL, WAF, CSRF, response over-exposure                                                                                         | [`red-team-attacks.test.ts`](tests/red-team-attacks.test.ts)       |
| 2    | Decompression bombs, session/cookie integrity, mTLS spoofing, HTTP Message Signatures, scopes, WebSocket protocol, idempotency replay                                                                           | [`red-team-attacks-2.test.ts`](tests/red-team-attacks-2.test.ts)   |
| 3    | Access control — spoofed crawlers (bot-guard), geo-block, IP reputation, auto-ban                                                                                                                               | [`red-team-attacks-3.test.ts`](tests/red-team-attacks-3.test.ts)   |
| 4    | Auditor-grade cross-control logic — nested response stripping, JWT `jwk`/`jku` key-injection, method-override, path-confusion, ReDoS bounds                                                                     | [`red-team-attacks-4.test.ts`](tests/red-team-attacks-4.test.ts)   |
| 5    | Cross-tenant cached-response disclosure (CWE-524) — idempotency + response-cache namespacing                                                                                                                    | [`red-team-attacks-5.test.ts`](tests/red-team-attacks-5.test.ts)   |
| 6    | Session fixation / cookie-tossing, BREACH, multipart DoS, single-encoded WAF decoding                                                                                                                           | [`red-team-attacks-6.test.ts`](tests/red-team-attacks-6.test.ts)   |
| 7    | Three-front offensive simulation — exfiltration, denial of service, RCE / persistence                                                                                                                           | [`red-team-attacks-7.test.ts`](tests/red-team-attacks-7.test.ts)   |
| 8    | OWASP WSTG pass — docs XSS, HTTP Parameter Pollution, verb tampering / Cross-Site Tracing, CORS origin matching                                                                                                 | [`red-team-attacks-8.test.ts`](tests/red-team-attacks-8.test.ts)   |
| 9    | Doyensec live-service pass — framework fingerprinting, account enumeration, id entropy, session puzzling, XXE impossibility, log injection, clickjacking/HSTS, Host-header injection, CORS preflight disclosure | [`red-team-attacks-9.test.ts`](tests/red-team-attacks-9.test.ts)   |
| 10   | Deep-dive campaigns — WAF multi-encoding evasion + the typed-contract backstop, JWT algorithm matrix, constant-time comparison timing analysis                                                                  | [`red-team-attacks-10.test.ts`](tests/red-team-attacks-10.test.ts) |
| 11   | Response-cache key completeness (CWE-524) — the request authority, the `tenancy()`-resolved tenant, and `Cookie` identity, plus the cache-ahead-of-tenancy boot guard and cache-key injection                   | [`red-team-attacks-11.test.ts`](tests/red-team-attacks-11.test.ts) |
| 12   | Router / `except()` path agreement — encoded traversal and control characters in captures, encoded separators, trailing-slash exemption bypass, WebSocket captures, fast-check property fuzzing                 | [`red-team-attacks-12.test.ts`](tests/red-team-attacks-12.test.ts) |
| 13   | Credential and echo hardening — comma-joined duplicate `Authorization` headers, `fileField()` filename echo spoofing                                                                                             | [`red-team-attacks-13.test.ts`](tests/red-team-attacks-13.test.ts) |

Waves 9–10 also record the framework's honest limitations rather than papering over them: the signature WAF uses bounded multi-decode (max two percent-decode passes) plus SQL block-comment stripping so classic double-encoding and `/**/` keyword splits are blocked, but triple-or-deeper encoding and novel signature evasions remain a residual gap (the typed schema contract is still the real backstop — see § Out of scope, "Insecure handler code"). The XXE / SOAP / WSDL family is **structurally inapplicable** because the framework speaks JSON only and rejects every non-JSON content type with `415`, leaving no XML parser to attack.

### Live black-box engagement (over-the-wire, not in-process)

The waves above exercise the framework through its in-memory dispatch
(`app.request()`). [`red-team-live/`](red-team-live) goes one level further: it
boots a **real server on a real TCP port** via the Node adapter's `serve()`,
then attacks it from a **separate attacker process** the way a bug-bounty hunter
would — `fetch()` over the wire for application-layer attacks and raw `net`
sockets for the wire-level classes the in-memory path can never model (request
smuggling, slowloris, header floods, malformed framing, the WebSocket upgrade
handshake). Because the target is its own process, a crash surfaces as
connection-refused — a real DoS finding — instead of taking the harness down.
Run it with `pnpm red-team:live`; it exits non-zero on any `VULNERABLE` finding.
The current engagement fires **60 probes** and the framework holds every one.

This is the layer that found and closed the one real defect of the campaign:
the Node adapter set `headersTimeout`/`requestTimeout` from `connectionTimeoutMs`
but left Node's `connectionsCheckingInterval` at its 30 s default, so a slowloris
survived far past the configured timeout. Fixed in
[`src/adapters/node.ts`](src/adapters/node.ts) (regression tests in
[`tests/node-adapter.test.ts`](tests/node-adapter.test.ts)).

**Coverage split — what is proven live vs. in-process.** Every in-scope class
that is reachable black-box over a socket is fired live; the remainder is
verified in-process because it has no HTTP surface to attack:

| Verified live over the wire (`red-team-live/`)                                                                   | Verified in-process (no socket surface)                                                                                            |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Auth bypass, JWT forgery (`alg:none` / bad-sig / scope escalation), privilege escalation, credential brute force | JWT expiry / `nbf` / issuer-audience / tampered-payload rejection (forging a _validly signed_ token needs the server secret)       |
| SSRF (metadata / loopback / private / `file:`), open redirect                                                    | `timingSafeEqual`, signed-value / HMAC primitives, WebSocket frame parse/encode, pagination cursor decode (pure library functions) |
| Injection (SQLi / XSS / cmdi / NoSQL), WAF, CSRF, CORS (simple + preflight)                                      | Refuse-to-boot guards, weak-secret rejection, cookie-attribute asserts (throw at construction)                                     |
| Prototype pollution, mass assignment, response over-exposure (API3)                                              | Nested/array response-stripping depth, WAF multi-encoding evasion nuance                                                           |
| Smuggling (dup `CL`, `TE`+`CL`), reserved-internal-header, CRLF splitting, TRACE/XST                             | Docs-HTML XSS escaping (`scalarHtml` / `redocHtml`)                                                                                |
| Header floods, oversized body, **slowloris**, rapid-connect/reset churn                                          | HTTP Message Signatures verify, secret-rotation arrays                                                                             |
| Method-override, HPP, content-type confusion, stack-bomb / hash-flood JSON                                       |                                                                                                                                    |
| Decompression bombs, idempotency replay + cross-tenant, concurrency shedding                                     |                                                                                                                                    |
| bot-guard / geo-block / auto-ban, basic-auth enumeration, spoofed mTLS (XFCC)                                    |                                                                                                                                    |
| CSWSH handshake, multipart magic-byte / size abuse, `except()` path-confusion                                    |                                                                                                                                    |
| Request-id entropy, clickjacking / HSTS posture, framework fingerprinting                                        |                                                                                                                                    |

Two findings during the live run were **false positives from the test target,
not the framework** — and both were a secure default catching sloppy app code:
returning an undeclared status code (caught by the response-contract guard,
OWASP API9) and trusting `X-Forwarded-For` in production without declaring a
proxy (refused by default; the IP-based middleware fail _closed_ rather than
trust a spoofable header). Documented residual limitations (the DNS-rebinding
TOCTOU window on `https:` and non-Node runtimes in `fetchGuard`; Node defaults
`pinDns: true` for `http:` when no custom `fetch` is supplied; still prefer an
operator egress firewall for defense-in-depth) are spelled out at their source
rather than hidden.

### Source-first audit (2026-11-04)

A coverage-led source audit of `src/` (audited ref `e7e98585`, Node 26.12.1,
macOS) followed the [Cloudflare security-audit methodology](https://github.com/cloudflare/security-audit-skill):
a deterministic coverage ledger, isolated hunters per trust boundary, coverage
critics after each wave, and two independent verifiers per candidate. Every
proof of concept ran in an OS sandbox (loopback-only network, empty
environment, scratch-only writes) against the real Node adapter or in-process
`app.fetch`. It confirmed 14 findings, all fixed in 1.20.0 with regression tests
in `tests/audit-2026-11-*.test.ts`. None was reachable with defaults alone. The
pattern is the one this document already warns about: guards that are correct
on their own but fail when composed, and second parsers that disagree with the
first.

| Severity | Class | Fixed behavior |
| --- | --- | --- |
| medium | `some()` state carry-over | A rejected branch's `ctx.state` (including `user` and the auth-ran record) is rolled back; `bearerAuth()`/`jwk()` set `user` only after `verify()` accepts. A revoked token can no longer lend its scopes, roles or tenant claim to a lower-privilege winning branch. |
| medium | Header-mode mTLS CN confusion | RFC 4514 DN parsing; an escaped comma cannot create a CN (see *Client-certificate identity parsing*). |
| medium | Deadline releases leases early | When `requestTimeoutMs` answers while a handler still runs, `concurrencyLimit()` slots, `idempotency()` reservations and the shutdown drain are held until it settles (bounded at 10 x `requestTimeoutMs`). |
| medium | `every()`/`some()` dropped proxy posture | All app-registration receivers (`behindProxy`, production, body limit) are chained, so every composed `rateLimit()`/`loginThrottle()` keys on the real client, not the proxy. |
| low | Hook body reads uncapped | See *Body-size DoS*. |
| low | `app.ws()` ignored `requireAuth` / group `auth` | Registration is refused unless `beforeUpgrade` is wrapped with `markWebSocketAuth()` or the route sets `acknowledgeUnauthenticated: true`. |
| low | Unsigned webhook id | `createWebhookSender()` signs `<id>.<timestamp>.<body>`; receivers pass `id` to `verifyWebhookSignature()` and dedupe only on a verified id. `webhook-event-type` stays unsigned for Standard Webhooks interop: route on a type inside the signed body. |
| low | Probe limiter identity | `healthcheck()`/`readinesscheck()`/`metrics()`/`cspReportRoute()` key on the resolved client IP (like `rateLimit()`), never on raw `X-Real-IP`/`Fly-Client-IP`. |
| low | Unvalidated `env` option | `app({ env })` outside `development`/`production`/`test` throws; 5xx detail is revealed only for an explicit development or test env. |
| low | `except(paths, cors())` | The CORS allow predicate is path-gated like the response decorator, so exempted paths keep the cross-origin write guard. |
| low | RFC 9421 `@query-param` | Names and values are percent-encoded per §2.2.8 and line breaks are refused, so one signature cannot verify a boundary-shifted query. |
| low | Idempotency key namespace | Store keys are labeled (`t=…\|s=…\|k=…`), so an unscoped key cannot address a scoped or tenant slot. |
| low | Allow-all `cors()` predicate | A predicate that accepts any origin counts as a wildcard and is refused in production like `origin: "*"`. |
| low | Scriptable-image detection | See the multipart accepted-risk note above. |

Three source-grounded leads depend on deployment facts and were hardened
fail-closed anyway: the Lambda adapter refuses event paths with dot segments,
`\`, `?` or `#` (so `new Request()` cannot re-route a path API Gateway already
authorized), integer `Mcp-Param-*` headers must be decimal (so a gateway parsing
`0x2A` cannot disagree with the tool), and a declared `Content-Length: 0` no
longer skips the body cap. Two candidates were rejected as matching documented
contracts. Deferred for a follow-up run: `ipReputation()` trust-knob parity with
the `behindProxy: "none"` boot refusal, `fetchGuard` pinning on non-Node runtimes
(needs Bun/Deno/workerd), and the v1.18.0 changes that landed after the audited
ref.

### Follow-up audit fixes (2026-11-07)

A quick, scoped run of the Cloudflare security-audit workflow reviewed
Node ingress, authentication/replay composition, and route body/deadline limits
at `e44e8f5a`. It used a deterministic four-unit coverage ledger, one hunter wave,
a coverage critic, independent candidate validation, and bounded offline Docker
fixtures with dummy principals. It confirmed three medium-severity defects in
opt-in compositions; the following fixes shipped in **1.21.1**:

| Boundary | Fixed behavior | Regression tests |
| --- | --- | --- |
| Current scopes versus stored responses | Replay admission requires an own `user.scopes` property, matching ordinary `requireScopes()` authorization. Inherited scopes can no longer authorize a stored response that a fresh request rejects. | `tests/replay-own-scope-authorization.test.ts` |
| Composed authentication versus earlier replay | Registration ordering expands an untouched `every()` bundle into its original layers, and opaque authentication-and-replay bundles run before replay-only bundles, so an earlier `responseCache()` cannot answer before a composed proof. The expansion is keyed on the merged `beforeHandle` function `every()` installed: a bundle whose `beforeHandle` was replaced by a wrapper (`markAuthHook()`, `except()`, `some()`, a spread) is ordered as one opaque hook, so the wrapper still runs. OR and path-exemption semantics remain intact, and MCP method-auth still rejects non-authentication middleware. | `tests/composed-auth-replay-order.test.ts`, `tests/mcp-method-auth.test.ts` |
| Expired queued requests versus shared capacity | Queue cancellation and finalizers remove waiters before acquisition, and slot handoff skips abandoned requests. A late waiter can no longer acquire a slot after its cleanup grace and permanently block unrelated requests. Already-running handlers retain their existing deadline lease protection. | `tests/concurrency-queue-abandonment.test.ts` |

The run also reproduced and fixed a **functional route-limit bug**, without
claiming a demonstrated security impact: lowering a raw route's body cap after
a global hook drains a clone now re-caps the retained tee branch. Direct body
streams and convenience readers enforce the lowered limit; the app-wide cap,
route raises, lazy reads, and authentication rejection remain intact. See
`tests/body-cap-retuning.test.ts`.

This is partial coverage, not a whole-framework clean bill of health. The
scaffolder, website, other runtime adapters, and unrelated protocol/crypto
internals were outside the hunting scope. Audit records and promoted fixture
output are retained outside the repository. Full offline package-gate
verification additionally needs a compatible Linux Git and esbuild toolchain;
missing tools must not be mistaken for a framework test failure or bypassed by
weakening a security gate.

### Follow-up audit fixes (2026-11-07, second pass)

A second scoped run of the same skill at `ff877a33` covered hook composition
(`every()` / `some()` / `except()`), the boot guards, cold-path request
parsing, WebSocket upgrades, pinned outbound fetches and route body limits.
Every candidate was independently re-verified during code review before
landing; the review itself found two regressions in the proposed fixes, which
ship fixed in the same change. All fixes are regression-tested in
`tests/audit-2026-11-combinators.test.ts` (section 3 for the audit findings,
section 4 for the review follow-ups).

| Boundary | Fixed behavior | Severity |
| --- | --- | --- |
| Outbound fetch versus a hostile upstream | A `205 Reset Content` through `fetchGuard({ pinDns: true })` threw inside `node:http`'s `'response'` callback as an **uncaught exception** (process crash; the fetch never settled). `205` takes the null-body path, and any `Response` the constructor refuses rejects that fetch instead of escaping. | High (availability) |
| Request budgets versus composed bundles | `every(requestId(), rateLimit())` hid the limiter's early-rejection hook, so a later `bearerAuth()` `401` never charged it and credential guessing was unthrottled. The hook is forwarded; a budget is billed **at most once per request** however bundles nest or are wrapped (`markAuthHook()`, `except()`, a spread). | Medium |
| OR-composed authentication | An `optional`-mode branch that saw no credential won `some()` as an anonymous pass-through before later branches ran, so a valid credential for a later branch could never authenticate. The pass-through now defers to the other branches and is honoured only when none denies; a pass-through recorded by an earlier optional hook cannot hide a branch either. | Medium (false deny / unexpected anonymous pass) |
| Scope guards inside `some()` / `except()` | The wrappers advertised an all-of union of their inner `requireScopes()`, refusing callers that satisfied their own branch and imposing exempted scopes on `/public`. The static marker is dropped; the conditional gate is ordered ahead of `responseCache()` / `idempotency()` so revocation still refuses a stored response. | Medium |
| Authentication before body inflation | `some()` pairing `preBody` auth with a default `requireScopes()` selected in `beforeHandle`, after `requestDecompression()` and body parsing. It now selects in `preBody`. | Medium |
| Boot guards versus `every()` | Cache-before-tenancy and replay-before-budget could not see inside `every()` and only compared first indices, missing a route-level `rateLimit()` after a global `responseCache()`. | Low |
| Prototype-pollution keys | Cold-path `ctx.query` / `ctx.headers` and WebSocket upgrade `ctx.query` / `ctx.headers` now drop `__proto__`, `constructor`, `prototype` like every other parsed record. | Low |

Also fixed without a demonstrated security impact: a per-route
`bodyLimitBytes` raised above the App default refused an adapter-pre-buffered
body that fit the route limit (`413`).

### Third-pass audit (2026-11-12)

This pass covered what the earlier ones left out of scope: the runtime
adapters other than Node, the `create-daloy` scaffolder, the CI gates, and the
docs site, plus the code the previous fixes introduced. Confirmed and fixed:
header-mode `clientCertAuth` registered in a group or plugin bypassing the
proxy guard; `some()` admitting a request behind an earlier auth hook; a
pre-body gate inside a demoted `some()` running after a stored-response
replay; path and `Host` differentials on the Deno adapter; a Node WebSocket
CLOSE frame that stopped the process; and smaller adapter, upload-probe,
scaffolder and CI-gate gaps. The full list is in `CHANGELOG.md`.

Two follow-ups landed the same week:

- **Request budgets are charged when validation fails.** Validation runs
  between `preBody` (authentication) and `beforeHandle` (where `rateLimit()`
  and `loginThrottle()` enforce). A request that authenticated and then
  failed validation was answered before any limiter ran, so it was never
  counted, and after the budget was spent a correct credential still got the
  validation error while a wrong one got `429`. The route's budgets are now
  charged on a validation failure, and an exhausted budget's `429` replaces
  the validation error.
- **The release workflow no longer trusts the ref it publishes.** Every
  publish job checks that the commit is on the default branch and reads the
  `SECURITY-CONTACTS.md` rotation from the default branch, and the release
  verify job runs the four
  gates that previously ran on pull requests only. The docs site lockfile is
  scanned daily (`vuln-scan.yml`).

Still open, and only changeable in the repository settings: the `main`
ruleset has no required status checks or required reviews, and the
`npm-publish` environment's deployment policy also allows `v*` branches,
which no documented flow uses. The publish jobs also take their environment
name from the `NPM_PUBLISH_ENVIRONMENT` repository variable when it is set,
so whoever can edit repository variables can point them at an unprotected
environment; leave it unset.

Later the same week the remaining leads were worked through. Fixed: boot
guards that judged the written hook order while the runtime reordered opaque
replay bundles ahead of a rate limit or tenancy resolver; WebSocket upgrades
that skipped the forwarded-header and duplicate-`Host` refusals; unbounded
draining of a GET/HEAD body; IP rules in IPv4-mapped form; and five CI gates
that stopped scanning after a comment-like string. Seeded property tests
(`tests/gate-composition-properties.test.ts`) now check random
`every()` / `some()` compositions against a reference model.

Two further rounds closed most of the gate gaps: `verify:secret-comparisons`
audits all of `src/`; the TLS-option, encoded-payload, dependency-specifier,
lockfile, agent-config, credential and lifecycle gates catch the ordinary
spellings; and allow markers need a reason. Still not caught, because each
needs a deliberate author rather than an accident: a banned call built from
concatenated strings or a variable module specifier, and an encoded blob
split into two shorter halves.

### Scoped audit (2026-11-26)

A scoped pass over the code changed since the third-pass audit confirmed three
framework findings, all fixed with regression tests in
`tests/audit-2026-11-26-src.test.ts`:

- **Rejection-shaped guard results inside combinators.** The earlier fix that
  refuses a hook result that is neither nothing nor a `Response` (a guard
  written as `return { status: 401 }`) missed two sites: `every()` wrapped by
  `except()`, `some()` or `markAuthHook()`, and the `preBody` of a `some()`
  branch that also has a `beforeHandle`. Both now refuse the value, and
  `markAuthHook()` records an authentication pass only when the hook returned
  nothing.
- **WebSocket `beforeUpgrade`.** The Node and Bun adapters accepted the
  upgrade for any decision that was not a `Response`, including `false` and
  `{ status: 401 }`. Such a decision now refuses the upgrade with a `500`.
- **Upload file names.** `fileField()` accepted a colon, so `D:evil.png`
  (drive-relative on Windows) and `a.php::$DATA` (an NTFS stream) passed, as
  did device names spelled `CON .txt`, `CONIN$` or `COM0`. All are refused by
  default now. The Windows file-system behaviour was not exercised on a
  Windows host.

The same pass confirmed four gaps in the CI gates, also fixed
(`tests/audit-2026-11-26-gates.test.ts`):

- **Comment stripper and lexer disagreement.** The stripper shared by six
  source gates ended a `//` comment only at LF, while JavaScript also ends it
  at a lone CR, U+2028 and U+2029, and it read a regex literal after an
  `if (...)` head as a division, so the `/*` inside `/[/*]/` opened a comment.
  Either way the code that followed was hidden from every gate. Both are now
  read the way the language reads them.
- **Unscanned extensions.** The gates walked `.ts`, `.mts`, `.js` and `.mjs`
  only, while `tsc` also compiles `.cts` and `.tsx` under `src/`. One shared
  predicate (`scripts/lib/source-files.ts`) now covers every extension the
  compiler accepts, and a test fails if `src/` gains a file no gate reads.
- **`verify:secret-comparisons`.** A secret compared through a call
  (`String(apiKey) === expected`), an optional chain, or a wrap that starts
  with the operator was not reported. Comparisons are now judged on the whole
  operand expression.
- **`evals/pilot`.** Its manifest, lockfile and workspace file were on no
  dependency gate's list. They are now, with a pilot-only allowlist, and a
  test fails when `git ls-files` finds a lockfile, workspace file or manifest
  that no gate reads. An override keyed `parent>child` is also judged on the
  child it replaces; it used to be judged on the parent.

Still not caught, in addition to the list above: a banned call spelled with a
unicode escape in the identifier, `Function(body)` with a non-literal
argument, and a secret held in a variable with a generic name (`token`,
`key`, `digest`).

### Repeatable local audits with the Cloudflare skill

The audit above used the upstream
[Cloudflare security-audit skill](https://github.com/cloudflare/security-audit-skill)
(MIT). It is a coding-agent workflow, not framework code, so it is **not
vendored in this repository**: install it at user level with the
[Skills CLI](https://skills.sh), the same way as any other agent skill, and
keep it current from upstream rather than from a copy here.

```sh
npx skills add https://github.com/cloudflare/security-audit-skill \
  --skill security-audit \
  --global
```

Reload the coding-agent session after installation so it discovers the skill,
then request `Use security-audit to audit src/ and the Node adapter`. The run
behind the fixes above was at upstream commit `c1c8a8c1`; record the upstream
revision you used alongside any audit notes you keep.

This is a **source-first agent workflow**, not a scanner to point at a URL.
Follow its coverage ledger, candidate validation, independent verification, and
reporting requirements for a full audit. Keep reports outside the repository;
use dummy identities and secrets, and never send repository code or captured
credentials to external services. Prior audit results are historical evidence,
not proof that the current revision is secure.

For runtime verification, run the existing commands **only inside the
skill-required OS sandbox**, against dedicated local fixtures:

```sh
pnpm test:red-team
pnpm red-team:live
pnpm red-team:live:mcp
pnpm red-team:live:wave2
```

The [live harness](red-team-live/README.md) starts its own Daloy targets; do not
redirect availability probes at an existing shared server. The sandbox must
block external networking, isolate loopback, allowlist the environment, expose
source and toolchain read-only, restrict writes to assigned scratch space, and
enforce CPU, memory, process, file, disk, and wall-clock limits. Use already
installed tools and dependencies; do not fetch them during the audit.

If those controls or a compatible local toolchain are unavailable, restrict the
run to read-only source inspection and record runtime verification as blocked.
Do not report an unexecuted probe as defended, an unresolved candidate as
confirmed, or a partial review as a completed audit. After any resulting
framework fix, add regression tests and run the repository's required gates.

### Hook phase decides what a short-circuiting middleware can preempt

A hook that returns a `Response` ends the chain for its phase. Any gate in the
_same_ phase as a middleware that short-circuits earlier can therefore be
skipped. The concrete case: `responseCache()` answers a hit from `beforeHandle`,
so a gate in `beforeHandle` mounted below it never runs.

Every built-in access-control gate therefore enforces from **`preBody`**, which
always precedes `beforeHandle` and makes them immune to mount order:

| Phase                          | Middleware                                                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `preBody` (order-independent)  | `bearerAuth`, `basicAuth`, `clientCertAuth`, `geoBlock`, `ipRestriction`, `botGuard`, `autoBan`, `ipReputation`      |
| `beforeHandle` (order matters) | `responseCache`, `idempotency`, `rateLimit`, `concurrencyLimit`, `csrf`, `fetchMetadata`, `requireScopes`, `tenancy` |

If you write your own gate, put it in `preBody` or register it ahead of the
cache. A custom guard in `beforeHandle` mounted below `responseCache()` **can**
be preempted by a cache hit. `responseCache()` ahead of `tenancy()` refuses to
boot in production, because that pair cannot be made safe by phase alone — the
cache key needs the resolved tenant.

Two entries in the `beforeHandle` column are access control and deserve a note,
because the table is meant to be audited against your own stack:

- **`requireScopes`** authorizes an already-authenticated caller. It is not
  preemptable by a cache hit under the defaults, because `responseCache()`
  declines to store or serve a request carrying `Authorization` or `Cookie` unless
  a `principal` names the caller — and then it partitions the key by that
  principal. Opting into caching credentialed responses without a `principal` (or
  a `Vary` that distinguishes callers) removes that protection.
  Replay middleware also checks the scopes every all-of `requireScopes()` on the
  route requires before serving a stored response (since 1.10.0 that includes
  every bundle inside `every()`, not only the first). Since 1.10.0
  `requireScopes(scopes, { phase: "preBody" })` moves the check into `preBody`,
  which makes it order-independent like the gates above. Its any-of form
  (`match: "any"`) cannot be expressed in the replay checks, so it is only
  accepted with `phase: "preBody"` and refuses to construct otherwise.
- **`fetchMetadata`** and **`csrf`** guard unsafe methods, which are not in
  `responseCache()`'s cacheable set (`GET`/`HEAD`), so a hit cannot arrive on a
  request they would have rejected.

A cache hit does legitimately bypass `rateLimit()` and `concurrencyLimit()`:
absorbing load is what the cache is for. Mount the limiter ahead of the cache if
you need every request counted regardless of cache outcome.

### When the client IP cannot be resolved

`resolveForwardedClientIp()` fails closed past one declared hop: a request whose
`X-Forwarded-For` is shorter than `trustedHops` never traversed the declared
topology, so it resolves to _no identity_ rather than to a value the caller
chose. What each middleware does with that answer differs by design, and the
aggregate is worth knowing before you rely on it as defense in depth:

| Middleware         | Unresolved client IP                                                                                 |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `ipRestriction`    | fail **closed** — `403`                                                                              |
| `geoBlock`         | **closed** with an `allow` list; **open** for `deny`-only (an unknown country is not on a deny list) |
| `autoBan`          | falls back to the unspoofable **TCP peer**; `onUnresolvedIdentity: "skip"` opts out                  |
| `ipReputation`     | falls back to the unspoofable **TCP peer**; `onUnresolvedIp: "allow"` opts out                       |
| `concurrencyLimit` | fail **open** — not subject to limiting                                                              |
| `rateLimit` / `loginThrottle` | the **TCP peer**; with no peer (edge / serverless), one shared `"global"` bucket, logged once in production as `rate-limit.shared-bucket` |

The fail-open entries are deliberate: a denylist cannot match an address it does
not have, and failing closed there would reject all traffic on any topology
hiccup. But it does mean a **direct-to-origin request that skips your CDN
disengages those controls**, so treat "every request reaches the app through my
proxy chain" as a security requirement, not a deployment detail. Bind the origin
to the proxy's network, or authenticate the hop. `autoBan` and `ipReputation` are the
exceptions: unlimited credential attempts is never an acceptable answer to "I
cannot identify you", and a denylist checked against the socket can only block,
so the peer fallback never admits anyone. With no trust option `ipReputation`
follows the App's `behindProxy` posture and otherwise checks the TCP peer
(before 1.20.0 it resolved no IP and never blocked anything). `urlFeed()` also
strips every caller-supplied request header on a cross-origin redirect, so a
feed's API key cannot follow the redirect to another host.

On edge and serverless platforms (Vercel, Cloudflare Workers, Netlify) there is
no TCP peer to fall back on, so `behindProxy: { hops: 1 }` is what lets
`rateLimit()` tell clients apart. `behindProxy: "none"`, `trustProxy`, and
`secureDefaults: false` all make every caller share one bucket that a single
client can exhaust. The production refusal for an unconfigured proxy therefore
recommends `behindProxy` by platform and never suggests disabling the guard.

### Anything that stores a response must partition it by caller

`responseCache()` and `idempotency()` both hand a stored response to a later
request. Both are therefore governed by RFC 9111 §3.5 / CWE-524: a store keyed on
the request alone will serve one principal's private data to the next caller.

The framework treats **both `Authorization` and `Cookie` as credentials**, because
a session cookie is the most common way a response becomes private:

- `responseCache()` declines to store or serve a credentialed request unless a
  `principal` names the caller, then partitions the key by that principal (and by
  the resolved tenant, when `tenancy()` is mounted).
- `idempotency()` namespaces by `scope`, which defaults to `Authorization`. A
  cookie-bearing request that resolves to **no** scope is refused with an
  actionable error rather than sharing a namespace — that is the cookie-session app
  that forgot `scope`. Supply `scope: (ctx) => ctx.state.session?.id`, or set
  `allowUnscopedCallers: true` when callers really are interchangeable.

  **`scope` is yours to get right when `Authorization` is not per-user.** A shared
  credential — a per-tenant API key, a service token, a gateway credential — with
  end users distinguished some other way resolves a scope, so no guard fires, and
  it partitions per tenant while every user inside one shares a namespace. The
  framework cannot detect this: a coarse scope is indistinguishable from a
  correctly per-user one, and rejecting every cookie-bearing request instead would
  reject the very common per-user-bearer-plus-browser-cookies shape. Pass `scope`
  whenever the credential does not name exactly one caller.

Two further rules apply to whatever is stored:

- **A credential is never stored.** `idempotency()` strips `Set-Cookie` (and the
  hop-by-hop / per-request fields) on capture, so a replay cannot re-issue the
  first caller's session — that is what turns a body disclosure into account
  takeover. It also cannot roll back a session rotation on a legitimate retry.
  `responseCache()` refuses to store a `Set-Cookie` response outright.
- **Stores are bounded.** The in-memory stores cap live entries and evict, rather
  than only sweeping expired ones; an unbounded response store is a memory-
  exhaustion primitive driven entirely by attacker-chosen keys. Supply a shared
  store for multi-instance deployments — and for any deployment whose key volume
  approaches the cap, since eviction costs exactly-once semantics for a retry that
  arrives after it.

If you write your own store-and-replay middleware, partition by caller and strip
credentials from what you keep. Neither is something a key prefix gives you.

### A client disconnect cannot hide a fault or poison a retry

`ctx.request.signal` aborts when the client hangs up (Node, Bun, Deno) or the
request times out, and the dispatcher records such a request as
`disconnectStatusCode` (`499`). Two rules keep a client from turning that into
a weapon:

- **Logs keep real faults.** Only a failure caused by the abort (the signal's own
  `reason`, or an `AbortError` in the error's `cause` chain) is logged quietly at
  `info`. Any other error thrown after the hang-up, including an upstream
  `TimeoutError`, is logged at `error` with its stack. Otherwise an attacker could
  trigger a bug and disconnect so the stack trace never reached your alerts.
- **Retries are not poisoned.** `idempotency()` releases the key instead of
  storing the synthesized `499`, so a client's retry after a dropped connection
  runs again rather than replaying an empty response for the whole TTL. The marker
  that identifies this response is internal and cannot be forged by a handler.

### DNS rebinding and unauthenticated routes

The cross-origin guard compares `Origin` with the request's own origin, which
comes from `Host`. A DNS-rebinding page sends an `Origin` and a `Host` that
are both the attacker's name, so they match and the guard passes. Set
`allowedHosts` to refuse unknown hosts with `400` before routing. When it is
unset, `serve()` on Node, Bun and Deno accepts only `localhost`,
`*.localhost` and IP literals in development (the usual rebinding target);
production and unknown environments accept any host, and `daloy doctor` warns
about that in production. MCP and A2A endpoints keep their own `Origin`
allowlists.

Routes are public unless something authenticates them. `requireAuth: true`
refuses, at registration and in every environment, any route without an
authentication hook in its effective chain unless it is marked
`public: true`.

The route-table boot guards (shadow auth, unauthenticated MCP / A2A,
cache ahead of tenancy, replay ahead of a budget, session without CSRF) run at
adapter startup through `app.assertSecureConfig()`, again on the first
request, and in CI through `daloy doctor`. With no environment signal they do
not refuse, but each would-be refusal is logged once as
`secure_defaults.env_indeterminate`.

### Out of scope (the framework will NOT defend)

- **Network-layer DoS** (SYN floods, amplification). Place DaloyJS behind a reverse proxy / WAF / DDoS service.
- **Insecure handler code.** SQL string concatenation, secrets in error messages, unvalidated input to OS shell.
- **Integrated template engines.** If you add `ejs` / `handlebars` / `pug` / `nunjucks`, you own the SSTI surface.
- **Credential storage and rotation.** Use `jose` / `argon2` / a dedicated IdP. The framework provides `bearerAuth`, `basicAuth`, signed-cookie `session`, and `jwt`/`jwk` helpers.
- **TLS termination.** Run behind HTTPS; the Node adapter speaks plain HTTP.
- **Runtime compromise.** If the Node/Bun/Deno binary or the host is compromised, no framework can help.

### Post-quantum cryptography

A large quantum computer breaks RSA, ECDSA, EdDSA and Diffie-Hellman. It does not break HMAC, SHA-2 or scrypt in the same way. What that means here:

- **Key exchange is not in core.** `@daloyjs/core` has no encryption and no key exchange, so "record now, decrypt later" is a property of the TLS your runtime and proxy negotiate (see § Out of scope, TLS termination). Use a runtime that offers the hybrid group `X25519MLKEM768`.
- **Token signatures are in core, and ML-DSA is available.** `jwk()`, `createJwtVerifier()` and `createJwtSigner()` take `ML-DSA-44` / `ML-DSA-65` / `ML-DSA-87` (FIPS 204, RFC 9964) through WebCrypto. They are never accepted unless the allowlist names them. The verifier requires `kty: "AKP"`, requires the key's `alg` to equal the token's algorithm (RFC 9964 makes `alg` mandatory and the key type is shared with other algorithms), checks that `pub` is canonical base64url of the exact length for the parameter set, and refuses a verification key that carries `priv`. A JWK whose key type does not fit the token's algorithm (a classical token selecting an `AKP` key, or the reverse) is a `JwtError` (`invalid_key`), never a raw `DOMException`. The resolver-JWK import cache holds plain objects only and keys them on every own member, so a key hidden in inherited or non-enumerable members is imported on each call instead of being answered from the cache. A runtime without ML-DSA rejects with `unsupported_alg`; there is no fallback to a classical algorithm.
- **Symmetric code paths need no change.** Session, cursor and webhook HMACs, `HS*` tokens and scrypt password hashes are unaffected.
- **Not yet covered.** `http-signatures` has only classical algorithms, and SLH-DSA is not available because WebCrypto does not provide it.

Details and a TLS check script: <https://daloyjs.dev/docs/security/post-quantum>.

### AI-accelerated attackers

LLMs and agentic tooling find subtle variants faster than humans. DaloyJS does not treat "AI on the other end" as a separate threat class — the same bug classes still get exploited. Our response is to shrink the surface and make defaults default-deny rather than to bolt on an "AI WAF":

- **No string-eval, no template engine, no shell helper in core.** SSTI and Thymeleaf-class bugs have no surface to land on.
- **Default-deny request path.** Body cap, header CRLF/NUL rejection, path-traversal rejection, real 405, per-handler timeout — all run in core before user code.
- **Constant-time secret handling, enforced by CI.** `timingSafeEqual()` plus `pnpm verify:secret-comparisons`.
- **Auth/router parity.** `except()` consumes the same `url.pathname` the router sees (Qinglong CVE class).
- **CSWSH blocked at registration.** `app.ws()` refuses-at-registration unless an origin policy is set.
- **Magic-byte file validation rejects scriptable images.**
- **No legacy `Buffer` API.** No uninitialized-memory leaks via response.
- **Webhook signature parsing is prefix-locked.** Padded-base64 signatures are not truncated into forged matches.
- **Supply chain treated as part of the request path.** See § Supply-chain security.
- **Documented operator boundary.** § Out of scope says what core does not defend.

### AI-assisted developers (Cursor / Copilot / Claude Code / Devin)

The mirror threat: an LLM IDE writes the code that ends up in production. Aikido x Windsurf's [joint write-up](https://www.aikido.dev/blog/security-ai-development-windsurf-aikido) catalogs the failure modes. The framework's posture:

- **Committed `.env` / private keys** — three-layer `verify:no-leaked-credentials` (filename + content gate at publish), daily `gitleaks` workflow, scaffolded `_gitignore` excludes `.env`.
- **Route reaches production without auth** — auth is **always explicit** via `beforeHandle`. `app.introspect()` and the OpenAPI spec list every route's `security` annotation. `except()` consumes the same pathname the router sees.
- **AI suggests raw SQL / shell / weak validation** — input validation is contract-first (Standard Schema before the handler). `pnpm verify:no-remote-exec` refuses `child_process` / `vm` / `eval` / `new Function` / remote `import` in core itself. Raw SQL in user handlers is the app's responsibility; docs point at parameterized queries.
- **AI pulls a vulnerable / typosquatted package** — `@daloyjs/core` has zero runtime deps. Across the repo: `ignore-scripts=true`, `minimum-release-age=1440`, `frozen-lockfile=true`, `verify-store-integrity=true`, `verify:lockfile-sources`, `verify:known-dep-names`, daily `vuln-scan.yml`.
- **AI Dockerfile / IaC exposes broad network access** — `create-daloy` does not scaffold IaC; if added later, the scaffolded `container-scan.yml` catches misconfigurations via Trivy on every PR.
- **AI weakens a built-in primitive** — caught by CODEOWNERS on sensitive paths + `verify:parity-audits` / `verify:governance-audits` / `verify:runtime-parity-audits` / `verify:routing-hardening-audits`.

What the framework **cannot** stop: an application author accepting an AI-suggested change that returns a password hash in a `GET`, hard-codes a production API key in an env-var default, or wires an LLM prompt to unvalidated input. Pair Daloy with an external SAST/SCA service (Aikido, Snyk, Socket, GitHub Advanced Security).

### Hardening roadmap (tracked, not yet shipped)

Items kept here briefly when shipped so the history remains auditable.

- **First-party JWT verification** with mandatory `alg` allowlist and first-party JWKS. **(shipped)**
- **Auto-shedding under pressure** (event-loop lag, RSS, heap) returning 503. Exposed as `loadShedding()`. **(shipped)**
- **CycloneDX 1.5 + SPDX 2.3 SBOM** in every tarball. **(shipped 0.34.0)**
- **First-party WebAuthn / passkeys** via a thin wrapper over a vetted library. _(tracked)_
- **Per-route capability-based body limits** derived from the route schema. _(tracked)_
- **SLSA build-level-3 attestations** beyond the existing npm provenance. _(tracked)_
- **Registry-signature verification for the pnpm lockfile.** _(tracked — blocked on a pnpm-native verifier; npm's `npm audit signatures` expects an npm lockfile and re-resolves a divergent graph.)_
- **Continuous fuzzing** of the untrusted-input parsers (JSON gate, cookie/header sanitizers, pagination cursor, cron, IP) via Jazzer.js, wired through [ClusterFuzzLite](https://google.github.io/clusterfuzzlite/) ([`.clusterfuzzlite/`](.clusterfuzzlite/)): a per-PR `code-change` run on `src/` changes plus a daily batch run. **(shipped)**
- **Third-party audit** once the API stabilizes around `1.0`. _(tracked)_
- **Public bug bounty** through huntr.dev (or equivalent) after the audit. _(tracked)_

---

## Supply-chain security (how DaloyJS is built and published)

We treat the package supply chain as an attack surface. Most controls below were designed against real npm supply-chain incidents, most recently the TanStack 2026-05-11 worm ([postmortem](https://tanstack.com/blog/npm-supply-chain-compromise-postmortem)) and the chalk/debug/node-ipc phishing campaigns.

### CI/CD

- **No `pull_request_target` anywhere.** Fork PRs run with the default `pull_request` trigger and have no access to repo secrets, GHA cache scope shared with `main`, or any publish-capable token.
- **Top-level `permissions: {}`** in every workflow; jobs opt in to the minimum scopes.
- **`actions/checkout` with `persist-credentials: false`.**
- **Third-party Actions are SHA-pinned.** `pnpm verify:actions-pinned` ([`scripts/verify-actions-pinned.ts`](scripts/verify-actions-pinned.ts)) refuses any `uses:` that is not a 40-char lowercase hex commit SHA, that interpolates `${{ … }}`, or that references a known-compromised action (`tj-actions/changed-files` per [CVE-2025-30066](https://nvd.nist.gov/vuln/detail/CVE-2025-30066), `reviewdog/action-setup` per CVE-2025-30154; see Socket's [tj-actions write-up](https://socket.dev/blog/github-actions-supply-chain-attack-puts-thousands-of-projects-at-risk)).
- **`step-security/harden-runner`** monitors and (on publish) blocks egress to anything other than the npm registry, GitHub, and Sigstore.
- **No GHA cache** in CI. Cache scope is shared between fork PRs and `main` — the bridge the TanStack 2026-05-11 worm used.
- **`zizmor`** statically analyses every workflow on every PR.
- **CodeQL** runs JS/TS and `actions` queries.
- **Opengrep** runs a second SAST engine (Aikido's LGPL-2.1 fork of Semgrep) with `p/security-audit`, `p/owasp-top-ten`, `p/cwe-top-25`, `p/javascript`, `p/typescript`, `p/nodejs`, `p/secrets`. Binary is verified with cosign keyless against `opengrep/opengrep`. See ["Launching Opengrep"](https://www.aikido.dev/blog/launching-opengrep-why-we-forked-semgrep).
- **ClusterFuzzLite** continuously fuzzes the untrusted-input parsers (JSON gate, cookie/header sanitizers, pagination cursor, cron, IP) with Jazzer.js: a per-PR `code-change` run on `src/` changes plus a daily batch run. Each target asserts the parser's documented contract, so a declared rejection is fine but any other throw or hang is a finding. Targets live in [`.clusterfuzzlite/`](.clusterfuzzlite/).
- **OpenSSF Scorecard** publishes continuously.
- **Daily SCA** runs `pnpm audit --prod` against the committed lockfile (cadence required by SOC 2 CC7.1; see Aikido's [SOC 2 automation guide](https://www.aikido.dev/blog/a-guide-to-automating-technical-vulnerability-management-for-soc-2)).
- **`gitleaks` secret scan** on every PR/push plus a daily full-history sweep. Binary verified by SHA-256.
- **OSV-Scanner** queries [OSV.dev](https://osv.dev/) + the OpenSSF [`malicious-packages`](https://github.com/ossf/malicious-packages) corpus, providing a second independent SCA feed.
- **Dependabot** weekly for npm + GitHub Actions.
- **`CODEOWNERS`** requires maintainer approval for `.github/`, `package.json`, the lockfile, `.npmrc`, and sensitive `src/` paths.

### npm publishing

- **Triggered only by a signed `v*` tag push or maintainer dispatch.** Never from a PR, branch, or shared fork runner.
- **`id-token: write` granted only on the publish job**, only after the protected `npm-publish` GitHub Environment requires explicit maintainer approval. No long-lived `NPM_TOKEN` anywhere.
- **CI stages; npm MFA approves.** The workflow uses `npm stage publish` rather than direct `npm publish`. The version is not installable until a maintainer runs `npm stage approve <stage-id>` (or approves on npmjs.com) with MFA. The tarball still comes from `release.yml`; the registry approval only promotes it.
- **Trusted Publisher must allow staging.** Each npm package must allow `npm stage publish` for repository `daloyjs/daloy`, workflow `release.yml`, environment `npm-publish`. Old "publish-only" configs fail with `OIDC permission denied for this action`.
- **`--provenance`** on every staged publish (Sigstore + OIDC bound to source commit + workflow run on Rekor).
- **Tag/version match verified** before `npm stage publish` runs.
- **Build and publish are split (from 1.5.4).** A job with no publish credentials builds the package, runs `npm pack`, and records the tarball's sha256. The publish job only verifies that hash and stages that exact tarball, so the credentialed job never runs the build.
- **No third-party install scripts run.** Install uses `--ignore-scripts`; required builders are allowlisted in `allowBuilds` in [`pnpm-workspace.yaml`](pnpm-workspace.yaml).
- **`@daloyjs/core` and `create-daloy` ship together.** A signed `v*` tag stages both; follow-up `workflow_dispatch` can narrow scope.

### Maintainer accounts

- **Hardware-backed 2FA mandatory** on npm and GitHub for every account with write access to the repo and every npm account with publish rights to `@daloyjs/core` or `create-daloy`. SMS factors are not permitted.
- **Active rotation** lives in [`SECURITY-CONTACTS.md`](SECURITY-CONTACTS.md). The pre-publish `verify` job refuses to publish unless `github.actor` is in the `<!-- BEGIN ACTIVE -->` block.
- **Quarterly disclosure exercise** re-verifies the private-disclosure inbox, the active rotation, the `npm-publish` Environment reviewers, and that every active contact's account-recovery-email domain still resolves to a domain they control. A lapsed-domain finding blocks the next publish.

### CI/CD platform compromise

If GitHub Actions itself is breached at the platform level, the worst-case exposure for a Daloy release is: an attacker who has bypassed `harden-runner`'s egress block AND the `npm-publish` Environment approval AND GitHub's OIDC issuer would still produce a tarball carrying a valid Sigstore provenance attestation bound to the malicious workflow run — visible publicly on the npm package page and on Rekor, and rejectable by consumer-side OIDC subject-claim policies. That is the residual risk; we deliberately accept it rather than run a self-hosted publish runner.

See [Aikido's "Preventing fallout from your CI/CD platform being hacked"](https://www.aikido.dev/blog/prevent-fallout-when-cicd-platform-hacked) for the recommendation set this section implements.

### Supply-chain attack classes blocked

The gates below close many specific campaigns. Rather than narrate each one, this section lists the **gate** once and the **campaigns it blocks**. Detailed campaign IOCs live in the regression tests cited.

#### `ignore-scripts=true` + `pnpm verify:no-lifecycle-scripts`

No `preinstall` / `install` / `postinstall` / `prepare` runs on install (the repo's `strictDepBuilds` + `allowBuilds` in `pnpm-workspace.yaml`, the pnpm scaffold's `ignoreScripts: true` in `pnpm-workspace.yaml`, the framework's own publish with `--ignore-scripts`). On pnpm 11+ the `.npmrc` spelling of these settings is ignored; the workspace keys are what pnpm reads. `pnpm verify:no-lifecycle-scripts` checks the published packages' own manifests (`@daloyjs/core`, `create-daloy`), not the dependency tree. This blocks install-script payloads only: a payload that runs when a package is imported (the `chalk`/`debug` and `node-ipc` compromises) is not stopped by it, and is mitigated only by the release-age cooldown and lockfile pinning. Blocks: `ua-parser-js` hijack, `coa` hijack, 60-package Discord-webhook campaign, Jade Sleet/Lazarus paired packages, BeaverTail/InvisibleFerret, Beamglea, RATatouille's install path, Qix/DuckDB future variants, GemStuffer, generic PoC archetype.

#### `minimum-release-age=1440` (24h cooldown)

Refuses any dependency published less than 24 h ago, for the installs that set it: the cooldown is consumer-side, so it protects this repo and projects that opt in (pnpm scaffolds do by default), and only against versions caught within the window. Most worm versions (Shai-Hulud, BlokTrooper, TanStack 2026-05-11, Qix 19-package + DuckDB, `node-ipc` 9.1.6/9.2.3/12.0.1, `xrpl@2.14.2`/`4.2.x`, Lazarus typosquats, `nayflore` packages, RATatouille, Telegram-bot SSH backdoor) are detected and yanked inside this window.

#### `pnpm verify:no-runtime-deps` (zero runtime deps)

`@daloyjs/core` has zero runtime deps; only `zod` is a peer. A consumer of `@daloyjs/core` carries no transitive runtime tree via us. Blocks every "transitive entry through the framework" scenario.

#### `pnpm verify:lockfile-sources` ([`scripts/verify-lockfile-sources.ts`](scripts/verify-lockfile-sources.ts))

Refuses lockfile entries from `git+` / `git://` / `ssh://` / `github:` / `gitlab:` / `bitbucket:` / `gist:` / raw `git@…` / tarball URLs outside `registry.npmjs.org`. Refuses `npm:<real>@<range>` aliasing without an explicit allowlist edit. Carries an exact-name blocklist of documented Lazarus / RATatouille / `node-ipc` / Telegram-bot / `nayflore` / `xuxingfeng` / Qix `name@version` / `string-width-cjs` family / Beamglea `redirect-[a-z0-9]{6}` IOCs.

#### `pnpm verify:known-dep-names` ([`scripts/verify-known-dep-names.ts`](scripts/verify-known-dep-names.ts))

Top-level deps in this repo must be on an explicit allowlist. Narrows slopsquatting / AI-hallucinated package names for the DaloyJS repo itself; it is a CI gate here, not something scaffolded apps get (catches the 60-package Discord-webhook names, `string-width-cjs` aliases, `xuxingfeng` typosquats, etc.).

#### `pnpm verify:no-remote-exec` ([`scripts/verify-no-remote-exec.ts`](scripts/verify-no-remote-exec.ts))

Refuses `node:child_process` / `child_process`, `node:vm` / `vm`, bare `eval(...)`, `new Function(...)` from a string, dynamic `import("https://...")` in `src/**`. Blocks BlokTrooper-style import-time payloads, Shai-Hulud, generic `curl … | sh` carriers, Lazarus `child_process.exec("node …")` second stages, Advcash `cp.spawn("/bin/sh")` reverse shells, `eval()`-decoded payloads, the "Hidden Trojan" archetype.

#### `pnpm verify:no-registry-exfiltration` ([`scripts/verify-no-registry-exfiltration.ts`](scripts/verify-no-registry-exfiltration.ts))

Refuses `rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED` mutation, `process.env.HOME = …`, references to host credential files (`~/.npmrc`, `~/.netrc`, `~/.gem/credentials`, `~/.yarnrc[.yml]`), `~/.ssh/authorized_keys`, AI-coding-agent credential directories (`~/.codex/` holding OpenAI Codex's `auth.json` OAuth/refresh token, `~/.claude/`), public IP-discovery endpoints, registry publish URLs, `global.X = require` / `globalThis['X'] = require` aliasing, `module.paths.push/.unshift`, leading-dot `.node_modules` paths, raw-IPv4 URLs (loopback/`0.0.0.0`/`localhost` allowed), `discord.com/api/webhooks`, `polyfill` campaign hosts. Carries campaign-specific IOC literals: GemStuffer paths, Jade Sleet `npmjsregister.com` + `~/.vscode/`, RATatouille C2 `85.239.62.36`, Telegram-bot `solana.validator.blog`, 60-package `ipinfo.io/json`, Discord-webhook URLs, Advcash `65.109.184.223` + shell-name literals (`/bin/sh`, `/bin/bash`, …), Lazarus BeaverTail `172.86.84.38` + browser-credential / wallet-keypair paths, xrpl `0x9c.xyz`, `nayflore`'s `api.verylinh.my.id` + `seska.json` + `rm -rf *`, Beamglea's 7 phishing hosts + `nb830r6x` + `beamglea.js` + `unpkg.com/redirect-<6char>`, Go-package Lazarus campaign's 7 C2 hosts + 2 path signatures + `wget … | bash` + `certutil -urlcache -split -f` LOLBin, and the `codexui-android` AI-token-theft class (`~/.codex/auth.json` Codex OAuth/refresh-token read exfiltrated as fake Sentry telemetry, plus the `~/.claude/` sibling target).

#### `pnpm verify:no-vulnerable-sandboxes` ([`scripts/verify-no-vulnerable-sandboxes.ts`](scripts/verify-no-vulnerable-sandboxes.ts))

Refuses `vm2`, `vm2-sandbox-escape`, `safe-eval`, `notevil`, `static-eval`, `eval-sandbox` as direct deps or in `pnpm-lock.yaml` (66 vulnerable `vm2` versions per [Socket](https://socket.dev/blog/free-certified-patches-for-critical-vm2-sandbox-escape)).

#### `pnpm verify:no-leaked-credentials` ([`scripts/verify-no-leaked-credentials.ts`](scripts/verify-no-leaked-credentials.ts))

Three layers: `package.json#files` whitelist, filename gate (`.env*` except `.env.example`/`.sample`/`.template`, `id_rsa*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.npmrc`, `.netrc`, `credentials*.json`, `secrets*.json`, `service-account*.json`, `*.kdbx`), content gate (AWS `AKIA…`, GitHub PATs, npm `npm_…`, Slack `xox?-…`, Stripe `sk_live_…`, Google `AIza…`, JWT-shaped strings, PEM private keys, `_authToken=` lines). Runs after `pnpm build` in publish jobs.

#### `pnpm verify:no-invisible-unicode` ([`scripts/verify-no-invisible-unicode.ts`](scripts/verify-no-invisible-unicode.ts))

Refuses Unicode Tag (U+E0000–U+E007F, GlassWorm carrier), zero-width / word-joiner mid-stream, bidi-override (Trojan Source), Private Use Area, mid-file BOM. See [GlassWorm](https://www.aikido.dev/blog/glassworm-strikes-react-packages-phone-numbers), [GlassWorm-2026](https://www.aikido.dev/blog/glassworm-returns-unicode-attack-github-npm-vscode), [Trojan Source](https://trojansource.codes).

#### `pnpm verify:no-encoded-payloads` ([`scripts/verify-no-encoded-payloads.ts`](scripts/verify-no-encoded-payloads.ts))

Refuses ≥4 consecutive `\xXX` hex escapes, ≥4 consecutive `\u00XX` printable-ASCII escapes, opaque base64/base64url blobs ≥200 chars. Closes the visible-carrier half of the Socket [Obfuscation 101](https://socket.dev/blog/obfuscation-101-the-tricks-behind-malicious-code) catalog. Real URLs, JWTs, short hashes, and non-ASCII Unicode escapes are unaffected.

#### `pnpm verify:no-redos-patterns`, `verify:no-weak-random`, `verify:no-unsafe-buffer`

Static gates against ReDoS-shape regexes in `src/**`, `Math.random()` for security uses, and `new Buffer(...)` / `Buffer.allocUnsafe*(...)`. See § Threat model for details.

#### `pnpm verify:no-polyfill-cdns` ([`scripts/verify-no-polyfill-cdns.ts`](scripts/verify-no-polyfill-cdns.ts))

Refuses references repo-wide (`src/`, `packages/create-daloy/templates/`, `website/`, `examples/`, blog posts, top-level docs) to 11 documented hijacked-CDN hosts (`cdn.polyfill.io`, `polyfill.io`, `polyfill.com`, `polyfillcache.com`, `polyfill-cdn.com`, `bootcss.com`, `bootcdn.net`, `staticfile.org`, `staticfile.net`, `unionadjs.com`, `xhsbpza.com`). See the [polyfill.io supply-chain attack write-up](https://www.aikido.dev/blog/polyfill-io-supply-chain-attack-what-do-you-need-to-do) and [Sansec's investigation](https://sansec.io/research/polyfill-supply-chain-attack). DNS-label boundary so legitimate hosts that merely share a suffix are not flagged.

#### `pnpm verify:no-bin-shadowing`, `verify:no-native-addons`, `verify:no-shrinkwrap`

Bin-script confusion ([Socket](https://socket.dev/blog/npm-bin-script-confusion)), native-addon toolchain (`node-gyp`, `node-pre-gyp`, `bindings`, `nan`, `node-addon-api`, …), and any `npm-shrinkwrap.json` in published packages.

#### `pnpm verify:no-toxic-skills`, `verify:no-toxic-agent-skills`, `verify:no-leaky-agent-skills`

Refuses AI-agent skill files (under `.agents/` or templates) that contain remote-exec, registry-exfiltration, weakened-defaults instructions, or credential prompts. The agent-instruction surface includes `SKILL.md`, `AGENTS.md`, `copilot-instructions.md`, `.cursorrules`, `CLAUDE.md`, `*.instructions.md`, and `*.prompt.md` — the `.cursorrules` / `CLAUDE.md` filenames were added after the **TrapDoor** crypto-stealer campaign ([Socket, 2026-05-24](https://socket.dev/blog/trapdoor-crypto-stealer)) weaponized them to smuggle zero-width-Unicode-hidden prompt injection that coaxes an AI assistant into exfiltrating SSH keys, wallet data, and cloud credentials.

#### `pnpm verify:no-agent-config-autorun` ([`scripts/verify-no-agent-config-autorun.ts`](scripts/verify-no-agent-config-autorun.ts))

Closes the surface the **Miasma** worm (a Mini Shai-Hulud variant) weaponized in June 2026: editor / AI-coding-agent _config files_ that silently auto-execute a command on folder open or agent-session start ([SafeDep, 2026-06-05](https://safedep.io/miasma-worm-ai-coding-agent-config-injection/)). Where the agent-skill gates above scan instruction _markdown_, this gate scans the _config_ triggers — the worm's "five launchers, one payload" commit. It refuses, repo-wide (including `_`-prefixed `packages/create-daloy/templates/` dotfiles): a `.vscode/tasks.json` task with `"runOn": "folderOpen"`; a `.claude/` or `.gemini/` `settings.json` carrying a `"type": "command"` hook (`SessionStart` is "a `postinstall` for your editor"); a `.cursor/rules/*.mdc` rule with `alwaysApply: true` that tells the agent to run a script; a `package.json` script that executes a JS/TS entrypoint out of a config directory (the `"test": "node .github/setup.js"` hijack); and a loose executable script dropped directly under `.github/` (the `.github/setup.js` dropper IoC). "Cloning the repo is safe. Opening it is not" — so a poisoned `create-daloy` template file would auto-run on the user's machine the instant they open the scaffold; this gate is the publish-blocking regression net. The detectors flag the _auto-run wiring_, not the mere presence of a `.vscode/` / `.claude/` directory, so a `settings.json` that only sets a theme or a `.mdc` rule that only states a convention does not trip it.

#### `pnpm verify:dep-licenses`

SPDX allowlist; rejects copyleft and unknown licenses.

Review note (2026-11-08): `PSF-2.0` added. `argparse` 3.x relabelled its licence from `Python-2.0` (already allowed) to `PSF-2.0`, the permissive, OSI-approved Python Software Foundation License 2.0 inside that same licence stack. It reaches the tree only through `js-yaml` 5.x and the dev-only Hey API code generator, and never ships in `@daloyjs/core`, which has zero runtime dependencies. No other Python-family id (`CNRI-Python*`) was added.

#### Parity / governance audits

- `verify:parity-audits` — refuses public setters on `request.url` / `request.path` / `request.method`, `ctx.respond = false`-style bypasses, `Referer`-based redirects, `AES-CBC` / `SHA-1` / third-party crypto in the cookie module, `allowInternal: true` / `app.inject()` dispatch.
- `verify:governance-audits` — refuses missing/stale `SECURITY-CONTACTS.md`, runtime deps in `@daloyjs/core`, removal of plugin-prerequisite refuse-to-boot or `topoSortExtensions` cycle detection, missing `permissions:` / `persist-credentials: false` / SHA pinning / `harden-runner` / `CODEOWNERS`.
- `verify:runtime-parity-audits` — `Cache-Control: no-store` on 401/403/429, `cspReportRoute()` discipline, `cors()` `allowMethods` discipline, reverse-proxy-helper absence, compression skip-already-encoded.
- `verify:routing-hardening-audits` — `useSemicolonDelimiter: false`, `allowErrorHandlerOverride: false`, `requestId()` `trustIncoming: false`, RFC 7231/5789 method allowlist, `Connection: close` on shutdown.

#### `daloy doctor --audit-defaults` (live config check)

Flags wildcard-credentials CORS, >24 h CORS `maxAge`, >25 MiB blanket body limits, zero `idleTimeoutMs` in production, and undocumented `allowUnsafeValidationDetails` / `exposeFrameworkIdentity` / `enableServerTimingInProduction` opt-ins.

### CPDoS (npm registry cache poisoning)

The registry-side bug ([Socket](https://socket.dev/blog/npm-registry-vulnerability-to-cache-poisoning-and-dos-attacks), [Lupin & Holmes](https://www.landh.tech/blog/20240603-npm-cache-poisoning/)) is not ours to patch, but the **consequences** are closed by existing gates:

- **Tarball substitution rejected** by `frozen-lockfile=true` + `prefer-frozen-lockfile=true` + `verify-store-integrity=true` (sha512 integrity in `pnpm-lock.yaml`).
- **Resolution pinned to `registry.npmjs.org`** by `verify:lockfile-sources`.
- **Availability bounded** by `minimum-release-age=1440` + the local pnpm content-addressed store (`pnpm install --offline` works during outages).
- **Surface minimized** by `verify:no-runtime-deps`.
- **Publish is registry-resilient** because the publish job runs `pnpm install --frozen-lockfile --ignore-scripts` and `pnpm verify:sbom` re-validates the SBOM before provenance signing.

### Token-value leaks in log lines (Composer/Packagist 2026-05-13 pattern)

See the [Socket write-up](https://socket.dev/blog/packagist-urges-immediate-composer-update). Two lessons: never embed a credential value in an error message; never validate a credential against a hardcoded format. DaloyJS posture:

- Every credential-rejection path in [`src/jwt.ts`](src/jwt.ts) / [`src/jwk.ts`](src/jwk.ts) / [`src/middleware.ts`](src/middleware.ts) / [`src/time-claims.ts`](src/time-claims.ts) throws fixed-string error messages. The rejected value is never interpolated.
- `bearerAuth()` and `jwk()` hand the verbatim token to the verifier — no hardcoded length/charset/prefix check, so new token shapes (GitHub `ghs_APPID_JWT`-style) flow straight through. The only refusal is a token containing whitespace or a comma, because `Headers` comma-joins duplicate `Authorization` headers and `Bearer a, Bearer b` must never read as one token (round 13 of the red-team suite).
- Key-based redaction in [`src/logger.ts`](src/logger.ts) masks `authorization`, `cookie`, `set-cookie`, `token`, `access_token`, `refresh_token`, `id_token`, `password`, `client_secret`, `x-api-key`, and LLM-provider headers at every depth.
- `redactJwtLikeStrings: true` (default) masks any `eyJ…\.eyJ…\.…` value under any key.
- `redactCredentialLikeStrings: true` (default) redacts substrings matching published opaque-credential shapes (GitHub `gh[opru]_…` / `github_pat_…`, Slack, AWS `AKIA…`/`ASIA…`, Stripe, npm, GitLab, Google, OpenAI, Anthropic) so an interpolated `"got token: ghs_…"` cannot leak. The `ghs_` matcher accepts `[A-Za-z0-9._-]{36,}` (not just opaque alphanumerics) so the [2026 stateless installation-token format](https://github.blog/changelog/2026-05-15-github-app-installation-tokens-per-request-override-header/) — a ~520-char `ghs_`-prefixed JWT with two dots, including the Actions `GITHUB_TOKEN` going forward — is redacted in full rather than truncated at the first `.`. Conservative lengths avoid false positives on UUIDs and short prefixes.

A custom logger plugged in via `new App({ logger: myPino })` bypasses these — `redactRecord()` is exported so a custom logger can apply the same policy in one line. Stack traces from `process.on("uncaughtException")` are out of scope; treat as fatal-shutdown in production.

### `fsnotify`-style governance disputes

Can a maintainer-dispute attack happen inside DaloyJS itself?

- The active rotation lives in [`SECURITY-CONTACTS.md`](SECURITY-CONTACTS.md), CODEOWNERS-protected; off-boarding is on the release checklist; `verify:governance-audits` refuses removing either file.
- Branch protection requires PR review; CODEOWNERS enforces for `package.json` / `pnpm-lock.yaml` / `.npmrc` / `.github/`. Release commits and `v*` tags are signed. The `npm-publish` Environment requires a second-maintainer approval. A single-maintainer push-then-tag does not produce a release on its own.
- `verify:governance-audits` + `zizmor` refuse silently weakening workflows; both gates run in CI and the pre-publish `verify` job.
- The pre-publish `verify` job refuses to publish unless the actor is in the **Active** block.
- Release authority moves in three places together: `SECURITY-CONTACTS.md`, `.github/CODEOWNERS`, and the signed-tag chain. we have never force-pushed `main` or deleted a published npm version.
- Quarterly disclosure exercise verifies recovery-email-domain ownership for every active contact.

What this does **not** cover: a consumer who depends on a different low-level package that hits its own fsnotify-shaped dispute (the consumer re-pins on a known-good lockfile, waits the 24 h cooldown, verifies provenance before adopting); two compromised Daloy maintainers acting in concert (mandatory hardware 2FA + off-boarding checklist make that expensive).

### AI-generated-code incident risk (Aikido State-of-AI 2026 survey)

Not an attack — a 450-practitioner survey ([State of AI in Security & Development 2026](https://www.aikido.dev/state-of-ai-security-development-2026)) whose findings (69% of orgs found AI-introduced vulnerabilities; 1 in 5 had a serious incident; tool sprawl and false positives drive risk; automated CI gates beat manual review) describe what _reduces_ incidents. DaloyJS's design follows that prescription: secure defaults mean AI-generated code on DaloyJS starts from a safer baseline (it still needs review), and the [`AGENTS.md`](AGENTS.md) "do not weaken a check" rule plus the fail-closed `verify:*` gates are automated, low-false-positive, in-pipeline guardrails on a single `pnpm verify:*` surface. NB: this survey does not itself cover slopsquatting — that thread is the ENISA §5.2 mapping above, defended by `verify:known-dep-names` + `minimum-release-age`.

### Container & base-image hardening

`create-daloy` scaffolded container templates close most of this gap with free, open-source controls. Detailed mapping to Aikido x Root.io's hardening guide and Aikido's container-scanning guide is in [`website/app/docs/security`](website/app/docs/security). Highlights:

- **`_Dockerfile`** uses `NODE_IMAGE` build-arg for digest pinning (`node:24-alpine@sha256:…`), two-stage build, `pnpm install --frozen-lockfile --ignore-scripts`, runner adds only `tini`, runs as non-root UID 1001, `STOPSIGNAL SIGTERM`, `HEALTHCHECK` against `/healthz`.
- **`container-scan.yml`** runs hadolint, Trivy filesystem (`scanners: vuln,secret,misconfig`, IaC misconfigurations in Terraform / Kubernetes / Helm / Dockerfile / CloudFormation), and Trivy image (`severity: HIGH,CRITICAL`, blocking on CRITICAL, `ignore-unfixed: true` for signal quality) on every PR, every push to `main`, and weekly cron.
- **Pin check** annotates unpinned `FROM` lines as PR warnings (skips `scratch` and ARG-templated images).
- **`docker` Dependabot ecosystem** opens digest-bump PRs.
- **Scaffolded `SECURITY.md`** prescribes runtime hardening: `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--security-opt=seccomp=default`, `--pids-limit`, memory/CPU limits, `--tmpfs /tmp:noexec,nosuid`. Kubernetes equivalents (`runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, `capabilities: { drop: ["ALL"] }`, `automountServiceAccountToken: false`) are documented in the same file.
- **`_dockerignore`** excludes `.env*` (except `.env.example`), `.git`, `node_modules`, `coverage`, `dist`, `*.log`.

Every scaffolded template ships the hardened `_Dockerfile` and `_dockerignore` above (with a runtime-appropriate base image via the `NODE_IMAGE` / `BUN_IMAGE` / `DENO_IMAGE` build-arg); the create-daloy test suite enforces this for all of them. For the serverless / edge platform templates (`vercel`, `cloudflare-worker`), production still rides the platform's managed runtime (`vercel deploy`, `wrangler deploy`), and their `Dockerfile` targets reproducible local development, CI, and self-hosting rather than the production runtime.

### ENISA Technical Advisory for Secure Use of Package Managers (March 2026) mapping

ENISA's [Technical Advisory for Secure Use of Package Managers](https://www.enisa.europa.eu/publications/enisa-technical-advisory-for-secure-use-of-package-managers) (v1.1, March 2026, [PDF](https://www.enisa.europa.eu/sites/default/files/2026-03/ENISA%20Technical%20Advisory%20-%20Package_Managers_Final.pdf)) is the EU reference checklist for _consuming_ third-party packages. It organises controls across a four-stage life cycle — **Select → Integrate → Monitor → Mitigate**. DaloyJS implements the advisory's integration checklist **as shipped defaults**, including the two controls ENISA itself flags as "optional / situational" or "more suited for high-security environments." This is the evidence map.

#### §4.1 Package selection / §4.2 Package integration

| ENISA recommendation                                                                                                                                                               | DaloyJS control                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Installation script prevention** — `ignore-scripts=true` (ENISA: _"may be more suited for high-security or isolated environments"_)                                              | **Default, not opt-in.** `ignore-scripts=true` in root [`.npmrc`](.npmrc) + every scaffolded template `_npmrc` + the publish flow; `pnpm verify:no-lifecycle-scripts` is the regression net.                         |
| **Pinning versions + release-age delay** — lockfile + `npm ci`; ENISA also lists `npm install --before=<date>` to _"avoid newly published versions"_ as "optional and situational" | **Default, not manual.** Committed `pnpm-lock.yaml` + `frozen-lockfile=true`; the cooldown is a standing policy: `minimum-release-age=1440` (24 h).                                                                  |
| **Integrity enforcement** — hash / lockfile verification (SHA-512)                                                                                                                 | `frozen-lockfile=true` + `verify-store-integrity=true` + committed lockfile + `pnpm verify:lockfile`.                                                                                                                |
| **Package source enforcement** — restrict to trusted registry, validate source URLs, reject tarball/`github:` installs                                                             | `registry=` pinned in `.npmrc`; `pnpm verify:lockfile-sources` ([`scripts/verify-lockfile-sources.ts`](scripts/verify-lockfile-sources.ts)) refuses any non-`registry.npmjs.org` source; `blockExoticSubdeps: true`. |
| **SBOM creation**                                                                                                                                                                  | Every tarball ships `dist/sbom.cdx.json` (CycloneDX 1.5) + `dist/sbom.spdx.json` (SPDX 2.3); `pnpm verify:sbom`.                                                                                                     |
| **Vulnerability checks in CI** — block builds on known-vulnerable components                                                                                                       | `pnpm audit --prod` daily + in `ci.yml` and the pre-publish `verify` job; OSV-Scanner against the OpenSSF `malicious-packages` corpus.                                                                               |
| **Trusted source / Trusted Publishing + provenance** (ENISA cites npm Trusted Publishing)                                                                                          | **OIDC trusted publishing** (no long-lived `NPM_TOKEN`) + `--provenance` Sigstore attestation on every staged publish. See § npm publishing.                                                                         |
| **Package signing & integrity verification**                                                                                                                                       | `--provenance` (Sigstore + Rekor) + SHA-512 lockfile integrity + `verify-store-integrity`.                                                                                                                           |
| **Maintainer reputation / internal allowlist** (ENISA: _"where feasible, maintain an internal allowlist of approved packages or maintainers"_)                                     | `pnpm verify:known-dep-names` ([`scripts/verify-known-dep-names.ts`](scripts/verify-known-dep-names.ts)) — exact-match top-level name allowlist; `@daloyjs/*` scope owned at the registry.                           |
| **Reduce dependencies / "assess whether the dependency is actually needed"**                                                                                                       | `@daloyjs/core` ships **zero runtime dependencies** (`pnpm verify:no-runtime-deps`) — the strongest possible form of attack-surface reduction.                                                                       |
| **Avoid pre/post-install scripts that download code from external URLs**                                                                                                           | `pnpm verify:no-lifecycle-scripts` + `verify:no-remote-exec` + `verify:no-registry-exfiltration`.                                                                                                                    |

#### §4.3 Package monitoring / §4.4 Vulnerability mitigation

| ENISA recommendation                                                                                                | DaloyJS control                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Automate vulnerability scanning in CI; track CVEs/advisories; monitor outdated versions; SBOM-driven monitoring** | Daily `pnpm audit --prod` + OSV-Scanner (OSV.dev + `malicious-packages`) + Dependabot (npm + Actions, weekly) + the published SBOM as the correlation source.                                                          |
| **Set alerts on maintainer ownership change / lapsed maintainer activity**                                          | The quarterly disclosure exercise verifies every active contact's recovery-email-domain ownership (the `node-ipc` account-recovery-takeover vector); CODEOWNERS guards `package.json` / lockfile / `.npmrc`.           |
| **Assess — exploitability + reachability (CVSS / EPSS / KEV / VEX, call-graph analysis)**                           | CodeQL + Opengrep run reachability/SAST on DaloyJS's own `src/**`. **Per-app reachability triage of a CVE in a consumer's dependency tree is the consumer's job** — a framework cannot perform it for downstream apps. |
| **Prioritise / Mitigate / Document & notify**                                                                       | CVSS-keyed Patch SLA (§ Response Target); GHSA disclosure with CVSS vector + fixed version; SBOM updated on every release.                                                                                             |

#### §5.2 AI-assisted development & "vibe-coding" — slopsquatting

ENISA §5.2 names **slopsquatting** (attackers pre-registering hallucinated package names that AI tools confidently emit) as a first-class AI-era threat, and recommends: maintain visibility over AI-selected packages, review their necessity, automate selection/integration controls in CI, and strengthen vulnerability assessment since upfront scrutiny is reduced. DaloyJS narrows both axes, with limits:

- **Name axis** — in the DaloyJS repo, `pnpm verify:known-dep-names` forces every top-level dependency onto an explicit allowlist, so a hallucinated `pnpm add <name>` cannot land without a reviewed PR diff. This is a CI gate in this repo; scaffolded apps do not get it, so in an app the name check is the app team's own review.
- **Time axis** — the `minimumReleaseAge: 1440` cooldown waits out the window in which a freshly-registered slop-squat is typically detected and unpublished. A squat nobody detects within a day is not caught by it.
- ENISA's other three AI-dev mitigations (visibility, necessity review, CI automation) are exactly what the `verify:*` gate family enforces mechanically, plus the zero-runtime-deps posture that minimises what an AI can pull in through the framework.

**Net:** the DaloyJS repo meets the ENISA integration checklist, and pnpm scaffolds get its install-time controls by default; the repo-only gates above are noted as such. The one area it does not (and structurally cannot) build in is per-consumer-app CVE reachability triage. Cross-references: the binding-law view of the same controls is the [§ EU Cyber Resilience Act (CRA) mapping](#eu-cyber-resilience-act-cra-mapping) above; the gate-by-gate campaign coverage is § Supply-chain attack classes blocked.

### Vibe-coder checklist (Aikido)

Mapping to [Aikido's "Vibe Check"](https://www.aikido.dev/blog/vibe-check-the-vibe-coders-security-checklist):

- **XSS / SSTI / path traversal** — see § Threat model. Core has no template engine; the docs page HTML-escapes interpolated values. Router rejects `..` / `//`. `fileField()` validates magic bytes.
- **SQL injection** — out of scope (no ORM); docs and blog posts use parameterized queries.
- **Secrets leakage** — scaffolded `_gitignore`, `_env.example`, `verify:no-leaked-credentials`, daily gitleaks.
- **Supply chain** — see § Supply-chain attack classes blocked.
- **Level 0 git hygiene + secrets + DDoS + don't roll your own auth/crypto** — covered by `_gitignore`, signed commits, body cap / timeout / `rateLimit` / `loadShedding`, first-party `bearerAuth` / `basicAuth` / `jwt` / `session` / `timingSafeEqual`.
- **Level 1 CI/CD + dependency monitoring + lockfiles + WAF** — CodeQL + Opengrep (SAST), DAST workflow (ZAP baseline), daily `pnpm audit` + OSV-Scanner, committed `pnpm-lock.yaml` + `verify-store-integrity` + `verify:lockfile`. WAF is operator territory; Daloy keeps its job small.
- **Level 2 containers + cloud** — see § Container & base-image hardening. Cloud account separation, CSPM, budget alerts are operator territory.

### Local secret pre-commit hook (Aikido Expansion Packs)

Optional defense-in-depth at the developer's keyboard:

- `pnpm scan:staged-secrets` runs the same credential patterns as `verify:no-leaked-credentials` against `git diff --cached`.
- `pnpm hooks:install` writes a `.git/hooks/pre-commit` shim. Refuses to overwrite a non-Daloy hook without `--force`.
- Paired with: CI-side `gitleaks` workflow, publish-time `verify:no-leaked-credentials`, `verify:secret-comparisons`, GitHub-native push protection.
- Bypass with `git commit --no-verify` (standard).
- Not auto-installed on `pnpm install` (the framework forbids install-time scripts).

---

## Quick reference

| Area                            | Where                                                                                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Disclosure policy               | This file, top                                                                                                       |
| Patch SLA                       | § Response Target → Patch SLA                                                                                        |
| CRA Annex I evidence            | § EU Cyber Resilience Act (CRA) mapping                                                                              |
| ENISA package-manager checklist | § ENISA Technical Advisory for Secure Use of Package Managers (March 2026) mapping                                   |
| Threat-class coverage           | § Threat model → In scope                                                                                            |
| Out-of-scope items              | § Out of scope                                                                                                       |
| Supply-chain gates              | § Supply-chain attack classes blocked                                                                                |
| AI-attacker posture             | § AI-accelerated attackers                                                                                           |
| AI-developer posture            | § AI-assisted developers                                                                                             |
| Container hardening             | § Container & base-image hardening                                                                                   |
| Maintainer rotation             | [`SECURITY-CONTACTS.md`](SECURITY-CONTACTS.md)                                                                       |
| `security.txt`                  | [https://daloyjs.dev/.well-known/security.txt](https://daloyjs.dev/.well-known/security.txt)                         |
| GHSA list                       | [https://github.com/daloyjs/daloy/security/advisories](https://github.com/daloyjs/daloy/security/advisories)         |
| Private report form             | [https://github.com/daloyjs/daloy/security/advisories/new](https://github.com/daloyjs/daloy/security/advisories/new) |
