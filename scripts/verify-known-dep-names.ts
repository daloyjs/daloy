/**
 * Slopsquatting / AI-package-hallucination dependency-name allowlist.
 *
 * Closes the residual gap documented in `SECURITY.md` §
 * "Slopsquatting / AI package hallucination (Aikido 2025 pattern)": the
 * window in which an AI coding assistant confidently emits
 * `pnpm add <hallucinated-name>` and an attacker has pre-registered
 * the hallucinated name on npm.
 *
 * The 24h `minimum-release-age=1440` cooldown in `.npmrc` already
 * defends the *time* axis (Aikido / Lasso research shows
 * hallucination-squat packages are typically detected and unpublished
 * inside that window). This gate defends the *name* axis: every
 * top-level dependency name across the workspace
 * (`dependencies` / `devDependencies` / `peerDependencies` /
 * `optionalDependencies`) must appear in {@link ALLOWED_DEP_NAMES}
 * below. Adding a new dep requires a one-line edit to this file in
 * the same PR — the resulting diff is the explicit "did you mean
 * exactly this package name?" review checkpoint that defeats
 * `pnpm add request-promise-native2` even when the cooldown has
 * elapsed and even when the AI agent is otherwise trusted.
 *
 * The list is exact-match and **deliberately small**. Subdependencies
 * resolved into `pnpm-lock.yaml` are NOT checked here — that is the
 * job of `verify:lockfile` (refuses non-registry sources) and
 * `verify:dep-licenses` (refuses non-permissive transitive licenses).
 * The Aikido write-up specifically calls out *direct* installs as
 * the slopsquatting attack vector — an LLM hallucinates a top-level
 * name, the developer / agent runs `pnpm add` against it, and the
 * malicious package becomes a direct dep. Pinning the top-level
 * surface is therefore the proportionate control.
 *
 * Exit code:
 *   0 — every dep name in every scanned `package.json` is on the
 *       allowlist.
 *   1 — at least one dep name is not on the allowlist; the offending
 *       names + the package.json paths that declared them are printed
 *       to stderr along with a slopsquatting-aware remediation hint.
 *
 * @since 0.36.0
 */

import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Explicit allowlist of every top-level dependency name declared
 * anywhere in the Daloy workspace (root, `website`,
 * `packages/create-daloy`, every scaffolded template).
 *
 * **To add a new dep:** add the exact name to this Set in the same PR
 * that introduces the dep in any `package.json`. The PR diff on this
 * file is the slopsquatting review checkpoint — reviewers should ask
 * "is this the package I expected, or is it a hallucination /
 * typosquat (`request-promise-native2`, `@types/fastify-helmet`,
 * `huggingface-cli`, etc.)?" before approving.
 *
 * **To remove a dep:** drop the matching `package.json` entry first,
 * then remove the name here.
 */
export const ALLOWED_DEP_NAMES: ReadonlySet<string> = new Set([
  // ----- @daloyjs/core (root package.json) -----
  // Validator peer (only runtime peer).
  "zod",
  // Build / test / generator / lint tooling (devDependencies).
  "@hey-api/openapi-ts",
  "@types/bun",
  "@types/node",
  "fast-check",
  "prettier",
  "tsx",
  "typescript",
  // ----- packages/create-daloy -----
  // (no runtime deps; CLI is zero-dep)
  // ----- website (Next.js docs/marketing site) -----
  // MCP endpoint deps, added with the website's move to mcp-handler.
  // Provenance checked against the registry before allowlisting, which is the
  // whole point of this gate — "the name resolves on npm" is not the bar, since
  // a typosquat resolves too:
  //   @modelcontextprotocol/server — inside the `@modelcontextprotocol` npm org
  //     scope, so only that org can publish it; a squatter cannot take the name.
  //   mcp-handler — unscoped, so checked directly: repository
  //     github.com/vercel/mcp-handler, maintainers include vercel-release-bot
  //     and zeit-bot. Vercel's own MCP adapter, not a lookalike.
  "@modelcontextprotocol/server",
  "mcp-handler",
  "@base-ui/react",
  "@next/third-parties",
  "@phosphor-icons/react",
  "@tailwindcss/postcss",
  "@types/react",
  "@types/react-dom",
  "@vercel/analytics",
  "@vercel/speed-insights",
  "class-variance-authority",
  "clsx",
  "cmdk",
  "eslint",
  "@eslint/eslintrc",
  "eslint-config-next",
  "linkedom",
  "next",
  "next-themes",
  "postcss",
  "prettier-plugin-tailwindcss",
  "react",
  "react-dom",
  "recharts",
  "shadcn",
  "sharp",
  "shiki",
  "tailwind-merge",
  "tailwindcss",
  "tw-animate-css",
  // Docs content pipeline (MDX pages, code-block notation, generated type
  // tables), borrowed from Fumadocs' approach.
  // Scoped names sit in orgs only their owners can publish to:
  //   @mdx-js/mdx, @shikijs/transformers, @babel/parser,
  //   @types/mdast, @types/mdx.
  // Unscoped names checked against the registry (repository + maintainers):
  //   remark-gfm — github.com/remarkjs/remark-gfm, wooorm / johno.
  //   mdast-util-to-string, mdast-util-mdx-jsx — github.com/syntax-tree, wooorm.
  //   github-slugger — github.com/Flet/github-slugger, wooorm.
  //   yaml — github.com/eemeli/yaml, eemeli (sole maintainer, long-standing).
  "@mdx-js/mdx",
  "@shikijs/transformers",
  "@babel/parser",
  "@types/mdast",
  "@types/mdx",
  "remark-gfm",
  "mdast-util-to-string",
  "mdast-util-mdx-jsx",
  "github-slugger",
  "yaml",
  // ----- scaffolded templates (packages/create-daloy/templates/*) -----
  "@daloyjs/core",
  "@cloudflare/workers-types",
  "vercel",
  "wrangler",
]);

/**
 * Package.json files scanned by the gate. Paths are relative to the
 * repo root.
 *
 * `website/.next/**` and `temp_tarball/**` are intentionally excluded:
 * they are build artifacts / extracted publish tarballs, not source.
 */
export const SCANNED_PACKAGE_JSONS: readonly string[] = [
  "package.json",
  "website/package.json",
  "packages/create-daloy/package.json",
  "packages/create-daloy/templates/bun-basic/package.json",
  "packages/create-daloy/templates/cloudflare-worker/package.json",
  "packages/create-daloy/templates/node-basic/package.json",
  "packages/create-daloy/templates/vercel/package.json",
  "workshop/package.json",
  "bench/cross-framework/package.json",
  "compat/typescript-6/package.json",
  ".clusterfuzzlite/package.json",
  "evals/pilot/package.json",
];

/**
 * Extra names allowed only in `evals/pilot/package.json`: the reporter the
 * eval pilot renders with. It runs in a no-network, read-only container and
 * is never part of the framework, the scaffolder, a template or the website.
 */
export const PILOT_ONLY_DEP_NAMES: ReadonlySet<string> = new Set(["deepeval"]);

/**
 * The dependency allowlist for one scanned manifest: the shared list, plus
 * the names that are acceptable only in that manifest's own project.
 *
 * @param rel - Manifest path relative to the repo root.
 * @returns The names that manifest may depend on.
 */
export function allowedDepNamesFor(rel: string): ReadonlySet<string> {
  if (rel.startsWith("bench/")) return new Set([...ALLOWED_DEP_NAMES, ...BENCH_ONLY_DEP_NAMES]);
  if (rel.startsWith("evals/pilot/")) return new Set([...ALLOWED_DEP_NAMES, ...PILOT_ONLY_DEP_NAMES]);
  return ALLOWED_DEP_NAMES;
}

/**
 * Extra names allowed only in `bench/cross-framework/package.json`: the other
 * frameworks the benchmark compares against. Kept apart from
 * {@link ALLOWED_DEP_NAMES} so none of them becomes acceptable in the
 * framework, the scaffolder, a template or the website.
 */
export const BENCH_ONLY_DEP_NAMES: ReadonlySet<string> = new Set([
  "@elysiajs/cors",
  "@elysiajs/jwt",
  "@elysiajs/node",
  "@fastify/cors",
  "@fastify/helmet",
  "@fastify/jwt",
  "@fastify/rate-limit",
  "@feathersjs/feathers",
  "@feathersjs/koa",
  "@hono/node-server",
  "@koa/cors",
  "@koa/router",
  "@nestjs/common",
  "@nestjs/core",
  "@nestjs/jwt",
  "@nestjs/platform-fastify",
  "@nestjs/throttler",
  "autocannon",
  "cors",
  "elysia",
  "esbuild",
  "express",
  "express-rate-limit",
  "fastify",
  "helmet",
  "hono",
  "jsonwebtoken",
  "koa",
  "koa-bodyparser",
  "koa-helmet",
  "koa-jwt",
  "koa-ratelimit",
  "pino",
  "reflect-metadata",
  "rxjs",
]);

/**
 * `pnpm-workspace.yaml` files whose `overrides:` block is checked. An
 * override silently swaps what a dependency name resolves to, so its names
 * get the same scrutiny as a direct dependency.
 */
export const SCANNED_WORKSPACE_FILES: readonly string[] = [
  "pnpm-workspace.yaml",
  "website/pnpm-workspace.yaml",
  "bench/cross-framework/pnpm-workspace.yaml",
  "packages/create-daloy/templates/bun-basic/pnpm-workspace.yaml",
  "packages/create-daloy/templates/cloudflare-worker/pnpm-workspace.yaml",
  "packages/create-daloy/templates/node-basic/pnpm-workspace.yaml",
  "packages/create-daloy/templates/vercel/pnpm-workspace.yaml",
  "evals/pilot/pnpm-workspace.yaml",
];

/** Transitive packages this repository pins through `overrides:`. */
export const ALLOWED_OVERRIDE_NAMES: ReadonlySet<string> = new Set([
  "brace-expansion",
  "browserslist",
  "esbuild",
  "ip-address",
  "js-yaml",
  "source-map-js",
]);

/**
 * Override names allowed only in `evals/pilot/pnpm-workspace.yaml`: the
 * reporter's own transitive pins (patched `uuid`, `protobufjs` and
 * OpenTelemetry core).
 */
export const PILOT_ONLY_OVERRIDE_NAMES: ReadonlySet<string> = new Set([
  "@opentelemetry/core",
  "protobufjs",
  "uuid",
]);

/**
 * Override names allowed only in `website/pnpm-workspace.yaml`: patched
 * versions of transitive packages the docs site's build tooling pulls in
 * (`css-what` via linkedom, `cross-spawn` and `minimatch` via the shadcn CLI).
 */
export const WEBSITE_ONLY_OVERRIDE_NAMES: ReadonlySet<string> = new Set([
  "cross-spawn",
  "css-what",
  "minimatch",
]);

/**
 * The override allowlist for one scanned workspace file.
 *
 * @param rel - Workspace file path relative to the repo root.
 * @returns The package names that file may override.
 */
export function allowedOverrideNamesFor(rel: string): ReadonlySet<string> {
  if (rel.startsWith("evals/pilot/"))
    return new Set([...ALLOWED_OVERRIDE_NAMES, ...PILOT_ONLY_OVERRIDE_NAMES]);
  if (rel.startsWith("website/"))
    return new Set([...ALLOWED_OVERRIDE_NAMES, ...WEBSITE_ONLY_OVERRIDE_NAMES]);
  return ALLOWED_OVERRIDE_NAMES;
}

/** An `overrides:` entry that is unknown or resolves outside the registry. */
export interface SuspiciousOverride {
  readonly source: string;
  readonly name: string;
  readonly specifier: string;
  readonly reason: "unknown name" | "non-registry specifier";
}

/**
 * Check the `overrides:` block of a `pnpm-workspace.yaml`.
 *
 * @param source - File label used in the findings.
 * @param yaml - Raw file text.
 * @param allowed - Names permitted as override keys.
 * @returns One finding per override whose package name is not allowed or
 *   whose target is an alias, a git source, a URL or a path.
 */
export function findSuspiciousOverrides(
  source: string,
  yaml: string,
  allowed: ReadonlySet<string> = ALLOWED_OVERRIDE_NAMES
): readonly SuspiciousOverride[] {
  const out: SuspiciousOverride[] = [];
  let inBlock = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^overrides:\s*$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (/^\S/.test(line)) break;
    const match = /^\s+["']?([^"':]+(?::[^"':]+)?)["']?\s*:\s*["']?([^"'#]*?)["']?\s*(?:#.*)?$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    const key = match[1]!.trim();
    const specifier = match[2]!.trim();
    // `name@range` or `parent>name`: the overridden package is the last name.
    // The range may itself contain `>` (`name@>=5.0.0 <5.0.12`), so read
    // the name from the front of the last `parent>child` segment instead of
    // splitting on `>`.
    // `parent@1.2.3>child` is tried first: read from the start, it named the
    // parent, so the package actually being replaced was never checked.
    const NAME = "(@?[a-z0-9._-]+(?:\\/[a-z0-9._-]+)?)(?:@.*)?$";
    const named =
      new RegExp(`[a-z0-9._-]>${NAME}`, "i").exec(key) ?? new RegExp(`^${NAME}`, "i").exec(key);
    const name = named?.[1] ?? key;
    if (!allowed.has(name)) out.push({ source, name, specifier, reason: "unknown name" });
    else if (!/^[\^~<>=*\d]/.test(specifier) && specifier !== "-") {
      out.push({ source, name, specifier, reason: "non-registry specifier" });
    }
  }
  return out;
}

interface PackageJsonLike {
  readonly name?: unknown;
  readonly dependencies?: Record<string, unknown>;
  readonly devDependencies?: Record<string, unknown>;
  readonly peerDependencies?: Record<string, unknown>;
  readonly optionalDependencies?: Record<string, unknown>;
}

export interface UnknownDependency {
  readonly source: string;
  readonly block: "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
  readonly name: string;
}

/**
 * An `"foo": "npm:bar@1.0.0"` dependency-aliasing entry. See
 * {@link findAliasedDependencySpecifiers} for why this is gated.
 *
 * @since 0.36.0
 */
export interface AliasedDependency {
  readonly source: string;
  readonly block: "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
  readonly name: string;
  readonly specifier: string;
}

const DEP_BLOCKS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

/**
 * Find every declared top-level dependency name in `pkg` that is not
 * present in `allowlist`. Pure / no I/O — safe to call from tests.
 */
export function findUnknownDependencyNames(
  source: string,
  pkg: PackageJsonLike,
  allowlist: ReadonlySet<string> = ALLOWED_DEP_NAMES
): readonly UnknownDependency[] {
  const out: UnknownDependency[] = [];
  for (const block of DEP_BLOCKS) {
    const map = pkg[block];
    if (!map || typeof map !== "object") continue;
    for (const name of Object.keys(map)) {
      if (!allowlist.has(name)) {
        out.push({ source, block, name });
      }
    }
  }
  return out;
}

/**
 * Find every dependency entry in `pkg` whose specifier uses npm's
 * package-aliasing syntax (`"foo": "npm:bar@1.0.0"`).
 *
 * Why this is gated: npm package aliasing is a documented
 * dependency-confusion vector (Jain & Stathako, Snyk research,
 * *"Exploring extensions of dependency confusion attacks via npm
 * package aliasing"*, Nov 2021). When a published package declares
 * `"x": "npm:y@1.0.0"`, the package's npmjs.com page lists `x` as a
 * dependency — even though `x` does not exist on the registry. An
 * attacker can then publish a malicious `x`, and developers who see
 * the dependency listed on the published page and run
 * `npm install x` get the squatted package. Daloy publishes
 * `@daloyjs/core` and `create-daloy`; we never want the published
 * dependency listing on npmjs.com to advertise a ghost name that
 * downstream users might install by hand. The gate is `npm:`-prefix
 * exact: a future legitimate alias would need to be added to an
 * explicit allowlist (mirror of {@link ALLOWED_DEP_NAMES}) in the
 * same PR that introduces it, providing the deliberate review
 * checkpoint that the threat model requires.
 *
 * Pure / no I/O — safe to call from tests.
 *
 * @since 0.36.0
 */
export function findAliasedDependencySpecifiers(
  source: string,
  pkg: PackageJsonLike
): readonly AliasedDependency[] {
  const out: AliasedDependency[] = [];
  for (const block of DEP_BLOCKS) {
    const map = pkg[block];
    if (!map || typeof map !== "object") continue;
    for (const [name, spec] of Object.entries(map)) {
      // Trimmed: npm ignores leading whitespace, so `" npm:evil@1"` is an alias too.
      if (typeof spec === "string" && spec.trim().startsWith("npm:")) {
        out.push({ source, block, name, specifier: spec });
      }
    }
  }
  return out;
}

/**
 * A `"foo": "git+https://github.com/x/y.git"` or
 * `"foo": "https://example.com/pkg.tgz"` dependency-specifier entry.
 * See {@link findGitOrUrlDependencySpecifiers} for why this is gated.
 *
 * @since 0.36.0
 */
export interface NonRegistryDependency {
  readonly source: string;
  readonly block: "dependencies" | "devDependencies" | "peerDependencies" | "optionalDependencies";
  readonly name: string;
  readonly specifier: string;
  readonly kind: "git" | "url";
}

/**
 * Match any of npm's documented git-dependency shorthands plus raw
 * `git@host:` SSH URLs. Mirrors `GIT_SOURCE_PATTERN` in
 * `verify-lockfile-sources.ts` but is anchored to the *start* of the
 * specifier (package.json specifiers are bare strings, not lockfile
 * YAML lines, so a leading `specifier:` prefix doesn't apply).
 */
const GIT_SPECIFIER_PATTERN =
  /^(?:github:|gitlab:|bitbucket:|gist:|git\+|git:\/\/|ssh:\/\/git@|git@[a-z0-9._-]+:)/i;

/**
 * Match a plain `http://` or `https://` URL specifier (npm "url" /
 * remote-tarball dependency). These are NOT git shorthands but
 * Socket's `httpDependency` critical alert flags them for the same
 * supply-chain reason: the tarball is not immutable, not signed by
 * the registry, and bypasses the registry's vetting pipeline.
 *
 * Bare `http(s)://…` strings used inside semver/tag specifiers (e.g.
 * `^1.0.0 || https://…`) are not real npm specifiers, so this
 * start-anchored match is safe.
 */
const URL_SPECIFIER_PATTERN = /^https?:\/\//i;

/**
 * Specifiers that resolve outside the registry without a recognisable
 * prefix: GitHub shorthand (`owner/repo`, `owner/repo#ref`) and another
 * registry (`jsr:`). `workspace:`, `catalog:` and `file:` stay allowed; they
 * resolve inside this repository.
 */
const OTHER_NON_REGISTRY_PATTERN = /^(?:jsr:|[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.*)?$)/;

/**
 * Find every dependency entry in `pkg` whose specifier is sourced
 * from a Git repository or a raw HTTP(S) URL instead of the
 * configured npm registry.
 *
 * Why this is gated: Socket's [Git dependency](https://socket.dev/alerts/gitDependency)
 * and [HTTP dependency](https://socket.dev/alerts/httpDependency)
 * critical alerts capture the failure mode in one line — *"the
 * dependency is not inherently immutable. This means the code can be
 * tampered with after it's downloaded, potentially injecting
 * malicious code into your project."* Git tags can be moved, branches
 * change without notice, raw `.tgz` URLs can be silently swapped on
 * the hosting origin, and none of those sources go through the
 * registry's vetting / provenance / integrity-hash pipeline.
 *
 * `pnpm verify:lockfile` already enforces this for resolved entries
 * in `pnpm-lock.yaml`, but template `package.json` files under
 * `packages/create-daloy/templates/*` are never installed in this
 * repo's lockfile — they ship verbatim into every user's scaffold.
 * Scanning the package.json files directly therefore closes the gap
 * between the lockfile gate and the templates we publish.
 *
 * Pure / no I/O — safe to call from tests.
 *
 * @since 0.36.0
 */
export function findGitOrUrlDependencySpecifiers(
  source: string,
  pkg: PackageJsonLike
): readonly NonRegistryDependency[] {
  const out: NonRegistryDependency[] = [];
  for (const block of DEP_BLOCKS) {
    const map = pkg[block];
    if (!map || typeof map !== "object") continue;
    for (const [name, spec] of Object.entries(map)) {
      if (typeof spec !== "string") continue;
      const trimmed = spec.trim();
      if (GIT_SPECIFIER_PATTERN.test(trimmed)) {
        out.push({ source, block, name, specifier: spec, kind: "git" });
        continue;
      }
      if (URL_SPECIFIER_PATTERN.test(trimmed)) {
        out.push({ source, block, name, specifier: spec, kind: "url" });
        continue;
      }
      // `owner/repo` is npm's GitHub shorthand and `jsr:` is another registry.
      if (OTHER_NON_REGISTRY_PATTERN.test(trimmed)) {
        out.push({
          source,
          block,
          name,
          specifier: spec,
          kind: /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.*)?$/.test(trimmed) ? "git" : "url",
        });
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const repoRoot = new URL("../", import.meta.url);
  const offending: UnknownDependency[] = [];
  const aliased: AliasedDependency[] = [];
  const nonRegistry: NonRegistryDependency[] = [];
  for (const rel of SCANNED_PACKAGE_JSONS) {
    const url = new URL(rel, repoRoot);
    let text: string;
    try {
      text = await readFile(url, "utf8");
    } catch (err) {
      console.error(`verify-known-dep-names: could not read ${rel} (${(err as Error).message})`);
      process.exitCode = 1;
      return;
    }
    let pkg: PackageJsonLike;
    try {
      pkg = JSON.parse(text) as PackageJsonLike;
    } catch (err) {
      console.error(`verify-known-dep-names: ${rel} is not valid JSON (${(err as Error).message})`);
      process.exitCode = 1;
      return;
    }
    offending.push(...findUnknownDependencyNames(rel, pkg, allowedDepNamesFor(rel)));
    aliased.push(...findAliasedDependencySpecifiers(rel, pkg));
    nonRegistry.push(...findGitOrUrlDependencySpecifiers(rel, pkg));
  }
  const overrides: SuspiciousOverride[] = [];
  for (const rel of SCANNED_WORKSPACE_FILES) {
    let yaml: string;
    try {
      yaml = await readFile(new URL(rel, repoRoot), "utf8");
    } catch (err) {
      console.error(`verify-known-dep-names: could not read ${rel} (${(err as Error).message})`);
      process.exitCode = 1;
      return;
    }
    overrides.push(...findSuspiciousOverrides(rel, yaml, allowedOverrideNamesFor(rel)));
  }
  if (overrides.length > 0) {
    console.error(`verify-known-dep-names: ${overrides.length} suspicious pnpm override(s):`);
    for (const o of overrides) {
      console.error(`  - ${o.source} → overrides["${o.name}"] = "${o.specifier}" (${o.reason})`);
    }
    console.error(
      "An override changes what a dependency name resolves to for the whole tree. " +
        "Check the name and add it to ALLOWED_OVERRIDE_NAMES in the same PR; the " +
        "target must be a registry version range."
    );
    process.exitCode = 1;
  }
  if (offending.length === 0 && aliased.length === 0 && nonRegistry.length === 0) return;
  if (offending.length > 0) {
    console.error(
      `verify-known-dep-names: ${offending.length} dependency name${
        offending.length === 1 ? "" : "s"
      } not on the slopsquatting allowlist:`
    );
    for (const v of offending) {
      console.error(`  - ${v.source} → ${v.block}["${v.name}"]`);
    }
    console.error(
      "If this is a legitimate new dependency, double-check the package name " +
        "against the upstream README / GitHub (slopsquat names like " +
        "`request-promise-native2`, `@types/fastify-helmet`, or " +
        "`huggingface-cli` often *sound* plausible) and then add the exact " +
        "name to ALLOWED_DEP_NAMES in scripts/verify-known-dep-names.ts in " +
        "the same PR. See SECURITY.md § Slopsquatting / AI package " +
        "hallucination for the threat model."
    );
  }
  if (aliased.length > 0) {
    console.error(
      `verify-known-dep-names: ${aliased.length} npm-alias dependency specifier${
        aliased.length === 1 ? "" : "s"
      } found (dependency-confusion-via-aliasing vector):`
    );
    for (const v of aliased) {
      console.error(`  - ${v.source} → ${v.block}["${v.name}"] = "${v.specifier}"`);
    }
    console.error(
      'An `"x": "npm:y@…"` alias causes npmjs.com to list `x` as a dependency ' +
        "on the published package page even though `x` is not a real registry entry — " +
        "a documented dependency-confusion vector (Jain & Stathako, Snyk, Nov 2021). " +
        "Inline the real package name instead. If a legitimate aliased dep is " +
        "truly required, add an explicit allowlist entry in " +
        "scripts/verify-known-dep-names.ts in the same PR."
    );
  }
  if (nonRegistry.length > 0) {
    console.error(
      `verify-known-dep-names: ${nonRegistry.length} non-registry dependency specifier${
        nonRegistry.length === 1 ? "" : "s"
      } found (Socket gitDependency / httpDependency vector):`
    );
    for (const v of nonRegistry) {
      console.error(`  - ${v.source} → ${v.block}["${v.name}"] = "${v.specifier}" (${v.kind})`);
    }
    console.error(
      "Git and raw-URL specifiers are not immutable: tags / branches can be " +
        "moved, .tgz files can be silently swapped, and none of these sources " +
        "go through the registry's vetting / provenance / integrity pipeline. " +
        "See https://socket.dev/alerts/gitDependency and " +
        "https://socket.dev/alerts/httpDependency. Replace with a versioned " +
        "registry specifier; if a fork is genuinely required, publish it under " +
        "a scoped name and add that name to ALLOWED_DEP_NAMES instead."
    );
  }
  process.exitCode = 1;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fileURLToPath(pathToFileURL(process.argv[1]).href) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  await main();
}
