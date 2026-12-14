import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, access, mkdir, writeFile, stat } from "node:fs/promises";
import { spawn, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "..");

async function runCreateDaloy(args, opts = {}) {
  return await new Promise((resolve) => {
    let output = "";
    const proc = spawn(process.execPath, [path.join(pkgRoot, "bin/create-daloy.mjs"), ...args], {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout.on("data", (chunk) => (output += chunk.toString()));
    proc.stderr.on("data", (chunk) => (output += chunk.toString()));
    proc.on("exit", (code) => resolve({ exitCode: code ?? 1, output }));
    proc.on("error", () => resolve({ exitCode: 1, output }));
  });
}

test("choiceInputMode prefers the controlling TTY when a wrapper hides raw mode on POSIX", async () => {
  process.env.DALOY_TEST_IMPORT = "1";
  let choiceInputMode;
  try {
    ({ choiceInputMode } = await import(
      `file://${path.join(pkgRoot, "bin/create-daloy.mjs")}?test=${Date.now()}`
    ));
  } finally {
    delete process.env.DALOY_TEST_IMPORT;
  }

  assert.equal(
    choiceInputMode({ stdinIsTTY: true, hasRawMode: true, platform: "darwin" }),
    "stdin"
  );
  assert.equal(
    choiceInputMode({
      stdinIsTTY: true,
      hasRawMode: false,
      platform: "darwin",
    }),
    "tty"
  );
  assert.equal(choiceInputMode({ stdinIsTTY: true, hasRawMode: false, platform: "linux" }), "tty");
  assert.equal(
    choiceInputMode({ stdinIsTTY: true, hasRawMode: false, platform: "win32" }),
    "numbered"
  );
  assert.equal(
    choiceInputMode({
      stdinIsTTY: false,
      hasRawMode: false,
      platform: "linux",
    }),
    "tty"
  );
});

async function importCliModule() {
  process.env.DALOY_TEST_IMPORT = "1";
  try {
    return await import(`file://${path.join(pkgRoot, "bin/create-daloy.mjs")}?test=${Date.now()}`);
  } finally {
    delete process.env.DALOY_TEST_IMPORT;
  }
}

test("parseMajorVersion extracts the leading major version, NaN on garbage", async () => {
  const { parseMajorVersion } = await importCliModule();
  assert.equal(parseMajorVersion("v24.3.0"), 24);
  assert.equal(parseMajorVersion("24.3.0"), 24);
  assert.equal(parseMajorVersion("10.8.2\n"), 10);
  assert.equal(parseMajorVersion(" 12.0.0 "), 12);
  assert.ok(Number.isNaN(parseMajorVersion("")));
  assert.ok(Number.isNaN(parseMajorVersion("not-a-version")));
  assert.ok(Number.isNaN(parseMajorVersion(undefined)));
});

test("checkNodeVersion enforces the Node >= 24 floor and fails open on garbage", async () => {
  const { checkNodeVersion, MIN_NODE_MAJOR, MIN_NPM_MAJOR, MIN_PNPM_MAJOR } =
    await importCliModule();
  assert.equal(MIN_NODE_MAJOR, 24);
  assert.equal(MIN_NPM_MAJOR, 12);
  assert.equal(MIN_PNPM_MAJOR, 11);
  assert.equal(checkNodeVersion("v24.0.0").ok, true);
  assert.equal(checkNodeVersion("v26.1.0").ok, true);
  const outdated = checkNodeVersion("v20.11.0");
  assert.equal(outdated.ok, false);
  assert.equal(outdated.major, 20);
  // Unparseable version → fail open so a valid-but-unusual runtime isn't blocked.
  assert.equal(checkNodeVersion("garbage").ok, true);
});

test("scaffolding on a supported Node does not trip the version preflight", async () => {
  // The test runner uses the dev machine's Node (>= 24), so a real scaffold
  // must succeed without emitting the "needs Node.js 24" guard message.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    const { exitCode, output } = await runCreateDaloy(
      [
        "node-preflight",
        "--template",
        "node-basic",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--yes",
      ],
      { cwd: tmpDir }
    );
    assert.equal(exitCode, 0);
    assert.doesNotMatch(output, /needs Node\.js/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("requiredTools maps each template + package manager to the CLIs it needs", async () => {
  const { requiredTools } = await importCliModule();

  // Node-flavored templates need Node plus the chosen package manager.
  assert.deepEqual(requiredTools({ template: "node-basic", packageManager: "pnpm" }), [
    "node",
    "pnpm",
  ]);
  assert.deepEqual(requiredTools({ template: "vercel", packageManager: "npm" }), ["node", "npm"]);
  assert.deepEqual(requiredTools({ template: "cloudflare-worker", packageManager: "yarn" }), [
    "node",
    "yarn",
  ]);

  // The Bun template targets the Bun runtime; Bun-as-package-manager dedupes.
  assert.deepEqual(requiredTools({ template: "bun-basic", packageManager: "bun" }), ["bun"]);
  assert.deepEqual(requiredTools({ template: "bun-basic", packageManager: "pnpm" }), [
    "bun",
    "pnpm",
  ]);

  // Runtime-only templates (deno) drive the runtime directly: no npm manager.
  assert.deepEqual(
    requiredTools({ template: "deno-basic", packageManager: "pnpm", skipPackageManager: true }),
    ["deno"]
  );
});

test("missingToolGuides returns only uninstalled tools, each with an install link", async () => {
  const { missingToolGuides } = await importCliModule();

  // Happy path: everything installed → nothing to surface.
  assert.deepEqual(await missingToolGuides(["node", "pnpm"], () => true), []);

  // Unhappy path: pnpm missing → it (and only it) comes back with a guide.
  const installed = new Set(["node"]);
  const missing = await missingToolGuides(["node", "pnpm"], (tool) => installed.has(tool));
  assert.deepEqual(missing, [{ tool: "pnpm", label: "pnpm", url: "https://pnpm.io/installation" }]);

  // The predicate may be async (mirrors the real PATH probe).
  const asyncMissing = await missingToolGuides(["bun"], async () => false);
  assert.deepEqual(asyncMissing, [{ tool: "bun", label: "Bun", url: "https://bun.sh" }]);

  // Unknown tool names are skipped rather than crashing on a missing guide.
  assert.deepEqual(await missingToolGuides(["totally-made-up"], () => false), []);
});

test("isToolInstalled finds a real binary and rejects a bogus one", async () => {
  const { isToolInstalled } = await importCliModule();

  // `node` is guaranteed on PATH while this very test runs under Node.
  assert.equal(await isToolInstalled("node"), true);
  assert.equal(await isToolInstalled("definitely-not-a-real-binary-xyz"), false);
  // An empty PATH means nothing can be found.
  assert.equal(await isToolInstalled("node", { PATH: "" }), false);
});

test("node-basic health route preserves literal true type", async () => {
  const source = await readFile(
    path.join(pkgRoot, "templates/node-basic/src/build-app.ts"),
    "utf8"
  );
  assert.match(source, /body:\s*\{ ok: true as const, uptime: process\.uptime\(\) \}/);
});

test("vercel template preserves the literal true type on the Node.js handler", async () => {
  const source = await readFile(path.join(pkgRoot, "templates/vercel/api/index.ts"), "utf8");
  assert.match(source, /body:\s*\{ ok: true as const, runtime: "vercel" as const \}/);
  // The template targets Vercel's Node.js runtime: it exports the `{ fetch }`
  // shape via toFetchHandler and must NOT pin the deprecated Edge runtime.
  assert.match(source, /export default toFetchHandler\(app\)/);
  assert.doesNotMatch(source, /runtime:\s*"edge"/);
  assert.doesNotMatch(source, /export\s+const\s+config\s*=/);
  // Vercel always proxies through its edge (sends x-forwarded-for), so the app
  // must declare the proxy posture or it 500s in production. The template
  // defaults to one trusted hop (Vercel's edge), overridable via env.
  assert.match(source, /behindProxy:\s*\{\s*hops:\s*Number\(/);
  assert.match(source, /TRUST_PROXY_HOPS/);
});

test("node-basic template auto-mounts /docs and /openapi.json outside production only", async () => {
  const source = await readFile(
    path.join(pkgRoot, "templates/node-basic/src/build-app.ts"),
    "utf8"
  );
  // `docs: "auto"` mounts /docs and /openapi.json only when the App is not in
  // production, so a deployed scaffold never publishes its schema. info.title / info.version fall back to the
  // top-level title / version App options and then to "DaloyJS API" / "0.0.0"
  // (they are NOT read from package.json), so the template leaves them unset
  // rather than hardcoding a name.
  assert.match(source, /docs:\s*"auto"/);
  assert.doesNotMatch(source, /^\s*docs:\s*true,/m);
  assert.match(source, /openapi:\s*\{/);
  assert.doesNotMatch(source, /info:\s*\{\s*title:\s*"My Daloy API"/);
});

test("templates never pass an explicit `production: false` for an unset NODE_ENV", async () => {
  for (const file of [
    "templates/node-basic/src/build-app.ts",
    "templates/bun-basic/src/build-app.ts",
    "templates/deno-basic/src/build-app.ts",
  ]) {
    const source = await readFile(path.join(pkgRoot, file), "utf8");
    // `production: <env> === "production"` evaluates to `false` when the
    // variable is unset or misspelled, which silences the framework's
    // indeterminate-environment warnings. The option must be asserted only
    // when the environment positively says production.
    assert.doesNotMatch(source, /production:\s*[A-Za-z_.]+\s*===\s*"production"/, file);
    assert.match(source, /===\s*"production"\s*\?\s*\{\s*production:\s*true\s*\}\s*:\s*\{\}/, file);
  }
});

test("every template is deny-by-default: requireAuth is on and the sample routes are marked public", async () => {
  const entries = {
    "node-basic": "src/build-app.ts",
    "bun-basic": "src/build-app.ts",
    "deno-basic": "src/build-app.ts",
    "cloudflare-worker": "src/index.ts",
    vercel: "api/index.ts",
  };
  for (const [template, entry] of Object.entries(entries)) {
    const source = await readFile(path.join(pkgRoot, "templates", template, entry), "utf8");
    assert.match(source, /^\s*requireAuth:\s*true,/m, `${template} must set requireAuth: true`);
    // Unhappy path: the switch must never ship turned off or commented out.
    assert.doesNotMatch(source, /requireAuth:\s*false/, `${template} must not disable requireAuth`);
    assert.doesNotMatch(source, /\/\/\s*requireAuth:/, `${template} must not comment requireAuth out`);
    // Each sample route opts out explicitly, right next to its operationId,
    // so an open route is always a visible decision.
    for (const operationId of ["healthz", "getBookById"]) {
      assert.match(
        source,
        new RegExp(`operationId: "${operationId}",\\n(\\s*//[^\\n]*\\n)+\\s*public: true,`),
        `${template} ${operationId} must be marked public: true`
      );
    }
    assert.equal(
      source.match(/^\s*public:\s*true,$/gm).length,
      2,
      `${template} must not mark any other route public`
    );
    const agents = await readFile(path.join(pkgRoot, "templates", template, "AGENTS.md"), "utf8");
    assert.match(agents, /Keep `requireAuth: true`/, `${template} AGENTS.md must keep the requireAuth tripwire`);
    const skill = await readFile(
      path.join(pkgRoot, "templates", template, "_agents/skills/daloyjs-best-practices/SKILL.md"),
      "utf8"
    );
    assert.match(skill, /Never remove `requireAuth`/, `${template} skill must explain the requireAuth refusal`);
  }
});

test("node-basic separates buildApp() from server boot so codegen has no side effects", async () => {
  const buildApp = await readFile(
    path.join(pkgRoot, "templates/node-basic/src/build-app.ts"),
    "utf8"
  );
  // Factory must be exported and must NOT import the serve() entrypoint —
  // importing `@daloyjs/core/node` here would let codegen accidentally pull
  // in the Node http server and start a listener.
  assert.match(buildApp, /export\s+function\s+buildApp\s*\(/);
  assert.doesNotMatch(buildApp, /from\s+"@daloyjs\/core\/node"/);

  const indexFile = await readFile(path.join(pkgRoot, "templates/node-basic/src/index.ts"), "utf8");
  assert.match(indexFile, /from\s+"\.\/build-app\.ts"/);
  assert.match(indexFile, /\bserve\s*\(\s*app\b/);

  const dump = await readFile(
    path.join(pkgRoot, "templates/node-basic/scripts/dump-openapi.ts"),
    "utf8"
  );
  // dump-openapi must use the factory, not import the server entrypoint
  // (that would boot the HTTP listener as a side effect of codegen).
  assert.match(dump, /from\s+"\.\.\/src\/build-app\.ts"/);
  assert.doesNotMatch(dump, /from\s+"\.\.\/src\/index\.ts"/);

  const tsconfig = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/node-basic/tsconfig.json"), "utf8")
  );
  const buildTsconfig = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/node-basic/tsconfig.build.json"), "utf8")
  );
  const pkg = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/node-basic/package.json"), "utf8")
  );
  // The OpenAPI dump script lives under `scripts/`; keep it inside the
  // project's tsconfig so editors load the Node type context for
  // `node:fs/promises` and `process`. Keep tests in the editor/typecheck
  // project too so scaffolded test files also get the Node globals.
  assert.deepEqual(tsconfig.include, ["src/**/*", "scripts/**/*", "tests/**/*"]);
  // Once scripts/tests are part of the program, `rootDir` must widen beyond
  // `src` so TypeScript does not fail with TS6059.
  assert.equal(tsconfig.compilerOptions.rootDir, ".");
  // Build output should still exclude tests, so the template uses a dedicated
  // build tsconfig for `pnpm build`.
  assert.equal(pkg.scripts.build, "tsc -p tsconfig.build.json");
  assert.equal(buildTsconfig.extends, "./tsconfig.json");
  // The production build compiles ONLY src/, rooted at src/, so the emitted
  // entrypoint is a flat dist/index.js — exactly what `start` and the Dockerfile
  // CMD run. scripts/dump-openapi.ts runs directly via Node's native type
  // stripping (see gen:openapi), never from dist; including it here would
  // re-root the output at the project dir (dist/src/index.js) and break
  // `node dist/index.js` at boot.
  assert.deepEqual(buildTsconfig.include, ["src/**/*"]);
  assert.equal(buildTsconfig.compilerOptions.rootDir, "src");
  assert.deepEqual(buildTsconfig.exclude, ["node_modules", "dist", "tests"]);
  // The build output path must match how the app is actually started.
  assert.equal(pkg.scripts.start, "node dist/index.js");
});

test("vercel template auto-mounts /docs and /openapi.json outside production only", async () => {
  const source = await readFile(path.join(pkgRoot, "templates/vercel/api/index.ts"), "utf8");
  assert.match(source, /docs:\s*"auto"/);
  assert.doesNotMatch(source, /^\s*docs:\s*true,/m);
  assert.match(source, /openapi:\s*\{/);
  assert.match(source, /info:\s*\{\s*title:\s*"My Daloy Vercel API"/);
});

test("vercel template routes all paths to a single api/index.ts via a rewrite", async () => {
  // Vercel maps `api/<file>` to `/api/<file>`. A DaloyJS app registers its
  // routes at the root (/healthz, /docs), so without a rewrite the deployed
  // site 404s at the root domain. The template ships a single `api/index.ts`
  // function plus a `/(.*)` -> `/api` rewrite so DaloyJS owns routing at the
  // root. Both pieces are required; this guards against regressing either.
  const pkgRootVercel = path.join(pkgRoot, "templates/vercel");
  // Single entrypoint named index.ts (not a per-path catch-all).
  await access(path.join(pkgRootVercel, "api/index.ts"));
  await assert.rejects(access(path.join(pkgRootVercel, "api/[...path].ts")));

  const vercelJson = JSON.parse(await readFile(path.join(pkgRootVercel, "vercel.json"), "utf8"));
  assert.ok(Array.isArray(vercelJson.rewrites), "vercel.json must declare a rewrites array");
  assert.ok(
    vercelJson.rewrites.some((r) => r?.source === "/(.*)" && r?.destination === "/api"),
    "vercel.json must rewrite every path to /api so DaloyJS routes at the root"
  );
});

test("cloudflare-worker template configures the proxy posture and docs", async () => {
  // Cloudflare Workers always run behind Cloudflare's edge (sets
  // x-forwarded-for), so without a declared proxy posture the production boot
  // guard returns 500 on every request. The template declares one trusted edge
  // hop, and keeps docs on "auto" so a deployed Worker publishes no schema.
  const source = await readFile(
    path.join(pkgRoot, "templates/cloudflare-worker/src/index.ts"),
    "utf8"
  );
  assert.match(source, /behindProxy:\s*\{\s*hops:\s*1\s*\}/);
  assert.match(source, /docs:\s*"auto"/);
  assert.doesNotMatch(source, /^\s*docs:\s*true,/m);
});

test("every template ships at least one runnable example test", async () => {
  // A scaffolded project's `test` task must find something to run — a template
  // that ships a `test` script but no test file makes `pnpm test` /
  // `deno task test` fail on the very first run. Each template ships at least
  // one happy + unhappy example test under tests/.
  const cases = [
    { template: "node-basic", match: /\.test\.ts$/ },
    { template: "bun-basic", match: /\.test\.ts$/ },
    { template: "vercel", match: /\.test\.ts$/ },
    { template: "cloudflare-worker", match: /\.test\.ts$/ },
    // Deno's test runner discovers files by the `_test.ts` suffix.
    { template: "deno-basic", match: /_test\.ts$/ },
  ];
  for (const { template, match } of cases) {
    const dir = path.join(pkgRoot, "templates", template, "tests");
    const entries = await readdir(dir).catch(() => []);
    const testFiles = entries.filter((f) => match.test(f));
    assert.ok(
      testFiles.length > 0,
      `${template} must ship at least one ${match} file under tests/ — its test script would otherwise find nothing to run`
    );
    // Each example test must cover an unhappy path, not just the happy one.
    const bodies = await Promise.all(testFiles.map((f) => readFile(path.join(dir, f), "utf8")));
    assert.ok(
      bodies.some((b) => /404/.test(b)),
      `${template} example tests must include an unhappy-path (e.g. 404) assertion`
    );
  }
});

test("every template ships a contract-gate test wired to runContractTests", async () => {
  // Scaffolded projects gate their OpenAPI contract under their own `test`
  // task: a missing/duplicate operationId, a response example that doesn't
  // match its schema, or a route with no responses fails CI before it can ship
  // a misleading spec or generate a wrong client. Deno discovers tests by the
  // `_test.ts` suffix; every other runtime uses `.test.ts`.
  const cases = [
    { template: "node-basic", file: "tests/contract.test.ts" },
    { template: "bun-basic", file: "tests/contract.test.ts" },
    { template: "vercel", file: "tests/contract.test.ts" },
    { template: "cloudflare-worker", file: "tests/contract.test.ts" },
    { template: "deno-basic", file: "tests/contract_test.ts" },
  ];
  for (const { template, file } of cases) {
    const body = await readFile(path.join(pkgRoot, "templates", template, file), "utf8");
    assert.match(
      body,
      /from "@daloyjs\/core\/contract"/,
      `${template} contract test must import the contract runner from @daloyjs/core/contract`
    );
    assert.match(
      body,
      /runContractTests\(/,
      `${template} contract test must invoke runContractTests`
    );
    // Happy path asserts ok===true; the unhappy path asserts ok===false against
    // a deliberately broken app, proving the gate can actually fail. Match all
    // three assertion styles the templates use: node/vercel/cloudflare
    // (`assert.equal`), deno (`assertEquals`), and bun (`expect(...).toBe`).
    assert.match(
      body,
      /(assert(?:Equals|\.equal)\(\s*report\.ok,\s*true|expect\(report\.ok\)\.toBe\(true\))/,
      `${template} contract test must assert the real app's contract is ok`
    );
    assert.match(
      body,
      /(assert(?:Equals|\.equal)\(\s*report\.ok,\s*false|expect\(report\.ok\)\.toBe\(false\))/,
      `${template} contract test must include an unhappy path proving the gate rejects a broken contract`
    );
  }
});

test("cloudflare-worker exports its App instance so the contract test can load it", async () => {
  // The Worker entry exports `default toFetchHandler(app)`; the contract test
  // needs the underlying `app`, so the entry must also export it by name.
  const body = await readFile(
    path.join(pkgRoot, "templates/cloudflare-worker/src/index.ts"),
    "utf8"
  );
  assert.match(body, /export\s*\{\s*app\s*\}/, "cloudflare-worker must export its App instance");
});

test("deno-basic maps the @daloyjs/core/contract subpath in its import map", async () => {
  // Deno resolves bare specifiers through deno.json `imports`; the contract
  // subpath isn't reachable without an explicit entry.
  const deno = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/deno-basic/deno.json"), "utf8")
  );
  assert.ok(
    deno.imports["@daloyjs/core/contract"],
    "deno.json must map @daloyjs/core/contract for the contract test"
  );
});

test("every template ships an opt-in pre-push contract-gate hook", async () => {
  // The hook is the localhost-only gate: `core.hooksPath` points at `.githooks`
  // once the user runs `hooks:install`, and the pre-push hook runs the contract
  // check before the push leaves the machine. It must skip gracefully (exit 0)
  // when tooling is absent — a missing dependency must never block a push.
  const cases = [
    { template: "node-basic", contains: "inspect --check src/build-app.ts" },
    { template: "vercel", contains: "inspect --check api/index.ts" },
    { template: "cloudflare-worker", contains: "inspect --check src/index.ts" },
    { template: "bun-basic", contains: "bun test tests/contract.test.ts" },
    {
      template: "deno-basic",
      contains: "deno test --allow-net --allow-env tests/contract_test.ts",
    },
  ];
  for (const { template, contains } of cases) {
    const hookPath = path.join(pkgRoot, "templates", template, "_githooks/pre-push");
    const hook = await readFile(hookPath, "utf8");
    assert.match(
      hook,
      /daloyjs-pre-push-contract-hook v1/,
      `${template} pre-push hook must carry the version sentinel`
    );
    assert.ok(hook.includes(contains), `${template} pre-push hook must run: ${contains}`);
    assert.match(
      hook,
      /exit 0/,
      `${template} pre-push hook must skip gracefully (exit 0) when tooling is missing`
    );
    // The template hook is the source of executability for the scaffold copy.
    const mode = (await stat(hookPath)).mode;
    if (process.platform === "win32") {
      const entry = execFileSync("git", ["ls-files", "--stage", "--", `templates/${template}/_githooks/pre-push`], {
        cwd: pkgRoot, encoding: "utf8",
      });
      assert.match(entry, /^100755 /, `${template} hook must carry Git's executable mode`);
    } else {
      assert.ok((mode & 0o111) !== 0, `${template} pre-push hook template must be executable`);
    }
  }
});

test("every template exposes contract + hooks:install via its task runner", async () => {
  for (const t of ["node-basic", "bun-basic", "vercel", "cloudflare-worker"]) {
    const pkg = JSON.parse(
      await readFile(path.join(pkgRoot, "templates", t, "package.json"), "utf8")
    );
    assert.ok(pkg.scripts.contract, `${t} must expose a "contract" script`);
    assert.equal(
      pkg.scripts["hooks:install"],
      "git config core.hooksPath .githooks",
      `${t} "hooks:install" must point core.hooksPath at .githooks`
    );
  }
  const deno = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/deno-basic/deno.json"), "utf8")
  );
  assert.ok(deno.tasks.contract, "deno-basic must expose a contract task");
  assert.equal(deno.tasks["hooks:install"], "git config core.hooksPath .githooks");
});

test("scaffolded projects keep the pre-push hook executable", async () => {
  // copyTemplate preserves the source file mode, so `.githooks/pre-push` must
  // arrive executable in the scaffold — otherwise `core.hooksPath` silently
  // skips it and the contract gate never runs.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "hook-exec";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const hookPath = path.join(tmpDir, projectName, ".githooks/pre-push");
    await access(hookPath);
    const mode = (await stat(hookPath)).mode;
    if (process.platform === "win32") {
      assert.equal(await readFile(hookPath, "utf8"), await readFile(path.join(pkgRoot, "templates/node-basic/_githooks/pre-push"), "utf8"));
    } else {
      assert.ok((mode & 0o111) !== 0, "scaffolded .githooks/pre-push must be executable");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("every template ships a hardened _Dockerfile and _dockerignore", async () => {
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"];

  for (const template of templates) {
    const dockerfile = await readFile(
      path.join(pkgRoot, "templates", template, "_Dockerfile"),
      "utf8"
    );
    const dockerignore = await readFile(
      path.join(pkgRoot, "templates", template, "_dockerignore"),
      "utf8"
    );

    // BuildKit syntax pin enables reproducible, modern builder features.
    assert.match(
      dockerfile,
      /^#\s*syntax=docker\/dockerfile:/m,
      `${template} Dockerfile must pin the BuildKit syntax`
    );
    // Base image must flow through an ARG so consumers can pin to an
    // immutable @sha256 digest at build time. The container-scan workflow
    // also warns when a FROM is not digest-pinned.
    assert.match(
      dockerfile,
      /^ARG\s+(NODE_IMAGE|BUN_IMAGE|DENO_IMAGE)=/m,
      `${template} Dockerfile must accept a base-image ARG for digest pinning`
    );
    assert.match(
      dockerfile,
      /^FROM\s+\$\{(NODE_IMAGE|BUN_IMAGE|DENO_IMAGE)\}/m,
      `${template} Dockerfile must consume the base image via the ARG`
    );
    // Non-root runtime user is non-negotiable.
    assert.match(
      dockerfile,
      /^USER\s+(app|bun|deno)\b/m,
      `${template} Dockerfile must drop to a non-root user`
    );
    // STOPSIGNAL lets the framework's graceful-shutdown drain fire.
    assert.match(
      dockerfile,
      /^STOPSIGNAL\s+SIGTERM\b/m,
      `${template} Dockerfile must set STOPSIGNAL SIGTERM`
    );
    // HEALTHCHECK must be present and must hit the local loopback (not a
    // remote host) so a compromised DNS does not turn the healthcheck
    // into an outbound oracle.
    assert.match(
      dockerfile,
      /^HEALTHCHECK\s/m,
      `${template} Dockerfile must declare a HEALTHCHECK`
    );
    assert.match(
      dockerfile,
      /http:\/\/127\.0\.0\.1:/,
      `${template} HEALTHCHECK must target 127.0.0.1`
    );
    assert.match(
      dockerfile,
      /\/healthz/,
      `${template} HEALTHCHECK must use the scaffolded health route`
    );
    assert.doesNotMatch(
      dockerfile,
      /\/readyz/,
      `${template} Dockerfile must not reference an unmounted readiness route`
    );
    // No curl, no bash extras — keeps the runtime surface minimal and
    // denies attackers a convenient exfiltration / dropper tool.
    assert.doesNotMatch(
      dockerfile,
      /\bapk\s+add\b[^\n]*\bcurl\b/,
      `${template} Dockerfile must not install curl in the runner`
    );
    // Lockfile-frozen, lifecycle-script-free dependency install matches
    // the .npmrc supply-chain defaults.
    assert.match(
      dockerfile,
      /(--frozen-lockfile|deno cache|--cached-only)/,
      `${template} Dockerfile must use a reproducible dependency install`
    );
    // Deno's capability model: the runtime CMD must boot the scaffolded app.
    // `--no-lock` avoids a NotCapable crash reading a deno.lock that the
    // runtime stage doesn't carry, and `--allow-env` must grant every var the
    // template's own src reads (PORT/DENO_ENV plus TRUST_PROXY_HOPS/PUBLIC_URL
    // from build-app.ts) — otherwise the container exits on the first read.
    if (template === "deno-basic") {
      assert.match(
        dockerfile,
        /--no-lock/,
        "deno Dockerfile runtime CMD must pass --no-lock (deno.lock is not copied into the runtime stage)"
      );
      assert.match(
        dockerfile,
        /--allow-env=[^"]*\bTRUST_PROXY_HOPS\b/,
        "deno Dockerfile --allow-env must grant TRUST_PROXY_HOPS (read in src/build-app.ts)"
      );
      assert.match(
        dockerfile,
        /--allow-env=[^"]*\bPUBLIC_URL\b/,
        "deno Dockerfile --allow-env must grant PUBLIC_URL (read in src/build-app.ts)"
      );
    }
    // .dockerignore must keep secrets, VCS metadata, and CI config out
    // of the build context.
    assert.match(dockerignore, /^\.git$/m, `${template} .dockerignore must exclude .git`);
    assert.match(dockerignore, /^\.env$/m, `${template} .dockerignore must exclude .env`);
    assert.doesNotMatch(
      dockerignore,
      /^(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lock|bun\.lockb|deno\.lock)$/m,
      `${template} .dockerignore must keep lockfiles in the build context`
    );
    if (template === "deno-basic") {
      assert.match(dockerignore, /^\.deno\/$/m);
    } else {
      assert.match(dockerignore, /^\.pnpm-store\/$/m);
    }
  }
});

test("pnpm templates ship hardened supply-chain .npmrc defaults", async () => {
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic"];

  for (const template of templates) {
    const source = await readFile(path.join(pkgRoot, "templates", template, "_npmrc"), "utf8");
    assert.match(
      source,
      /^ignore-scripts=true$/m,
      `${template} should block dependency lifecycle scripts`
    );
    assert.match(
      source,
      /^minimum-release-age=1440$/m,
      `${template} should wait 24h before fresh package installs`
    );
    assert.match(
      source,
      /^verify-store-integrity=true$/m,
      `${template} should verify pnpm store integrity`
    );
    assert.match(
      source,
      /^prefer-frozen-lockfile=true$/m,
      `${template} should prefer reproducible installs`
    );
    assert.match(
      source,
      /^strict-peer-dependencies=true$/m,
      `${template} should fail closed on peer dependency drift`
    );
  }
});

test("pnpm templates ship a local SCA `audit` script", async () => {
  // Aikido's "SCA in the IDE" write-up
  // (https://www.aikido.dev/blog/sca-in-ide-scan-and-fix-dependencies)
  // argues that developers should be able to scan their dependency tree
  // for known CVEs *locally*, not only in CI. DaloyJS already runs
  // `pnpm audit --prod` and OSV-Scanner on every PR and on a daily
  // schedule (see `.github/workflows/vuln-scan.yml` and
  // `.github/workflows/osv-scan.yml`), but the scaffolded user project
  // is the layer closest to the IDE. Every shippable template must
  // therefore expose an out-of-the-box `audit` script so a developer can
  // run a production-tree SCA scan with a single command from their
  // editor's task runner.
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic"];

  for (const template of templates) {
    const pkg = JSON.parse(
      await readFile(path.join(pkgRoot, "templates", template, "package.json"), "utf8")
    );
    assert.equal(
      pkg.scripts.audit,
      "pnpm audit --prod",
      `${template} should ship an \`audit\` script for local SCA scans`
    );
  }
});

test("templates do not hardcode package-manager engine floors (injected per manager by the CLI)", async () => {
  // The npm >= 12 and pnpm >= 11 floors only make sense for scaffolds that
  // picked that manager. Templates must not ship them in `engines`, or
  // projects on other managers would inherit an irrelevant constraint. The
  // CLI injects each floor only when the user picks the matching manager.
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic"];

  for (const template of templates) {
    const pkg = JSON.parse(
      await readFile(path.join(pkgRoot, "templates", template, "package.json"), "utf8")
    );
    assert.equal(pkg.engines?.npm, undefined, `${template} should not hardcode engines.npm`);
    assert.equal(pkg.engines?.pnpm, undefined, `${template} should not hardcode engines.pnpm`);
  }
});

test("npm scaffolds get an engines.npm >= 12 floor; pnpm scaffolds get engines.pnpm >= 11", async () => {
  for (const packageManager of ["npm", "pnpm"]) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
    const projectName = `${packageManager}-engine`;
    try {
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            path.join(pkgRoot, "bin/create-daloy.mjs"),
            projectName,
            "--template",
            "node-basic",
            "--package-manager",
            packageManager,
            "--no-install",
            "--no-git",
            "--yes",
          ],
          { cwd: tmpDir, stdio: "ignore" }
        );
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0);
      const pkg = JSON.parse(
        await readFile(path.join(tmpDir, projectName, "package.json"), "utf8")
      );
      if (packageManager === "npm") {
        assert.equal(pkg.engines?.npm, ">=12.0.0");
        assert.equal(pkg.engines?.pnpm, undefined, "npm scaffolds must not inherit the pnpm floor");
      } else {
        assert.equal(pkg.engines?.npm, undefined);
        assert.equal(
          pkg.engines?.pnpm,
          ">=11.0.0",
          "pnpm scaffolds must pin the pnpm >= 11 floor (older pnpm silently ignores minimumReleaseAge)"
        );
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }
});

test("pnpm templates ship workspace-level supply-chain defaults", async () => {
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic"];

  for (const template of templates) {
    const source = await readFile(
      path.join(pkgRoot, "templates", template, "pnpm-workspace.yaml"),
      "utf8"
    );
    assert.match(
      source,
      /^minimumReleaseAge:\s*1440$/m,
      `${template} pnpm-workspace.yaml should wait 24h before fresh package installs`
    );
    assert.match(
      source,
      /^blockExoticSubdeps:\s*true$/m,
      `${template} pnpm-workspace.yaml should block exotic subdependency sources`
    );
  }
});

test("pnpm scaffolds keep hardened .npmrc", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "pnpm-secure";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const npmrc = await readFile(path.join(tmpDir, projectName, ".npmrc"), "utf8");
    assert.match(npmrc, /^ignore-scripts=true$/m);
    assert.match(npmrc, /^minimum-release-age=1440$/m);

    const workspace = await readFile(path.join(tmpDir, projectName, "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, /^minimumReleaseAge:\s*1440$/m);
    assert.match(workspace, /^blockExoticSubdeps:\s*true$/m);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("npm scaffolds ship an npm-native hardened .npmrc without pnpm-specific keys", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "npm-clean";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "vercel",
          "--package-manager",
          "npm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    // npm scaffolds get npm's own names for the guardrails: the npm >= 12
    // engine floor, no dependency install scripts, and a 1-day release age.
    // pnpm-only keys must not leak in (npm warns on unknown keys).
    const npmrc = await readFile(path.join(tmpDir, projectName, ".npmrc"), "utf8");
    assert.match(npmrc, /^engine-strict=true$/m);
    assert.match(npmrc, /^ignore-scripts=true$/m);
    assert.match(npmrc, /^min-release-age=1$/m);
    assert.doesNotMatch(npmrc, /minimum-release-age/);
    assert.doesNotMatch(npmrc, /verify-store-integrity/);
    await assert.rejects(access(path.join(tmpDir, projectName, "pnpm-workspace.yaml")));
    // The README cooldown note names npm's setting instead of being dropped.
    const readme = await readFile(path.join(tmpDir, projectName, "README.md"), "utf8");
    if (readme.includes("Install refused right after a DaloyJS release")) {
      // `\r?` keeps the check portable to a CRLF (autocrlf) Windows checkout.
      assert.match(readme, /`min-release-age` in(\r?\n> | )`\.npmrc`/);
      assert.doesNotMatch(readme, /pnpm-workspace\.yaml`\), a supply-chain/);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("yarn and bun scaffolds keep no pnpm-specific .npmrc or pnpm-workspace.yaml", async () => {
  for (const packageManager of ["yarn", "bun"]) {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
    const projectName = `${packageManager}-clean`;
    try {
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            path.join(pkgRoot, "bin/create-daloy.mjs"),
            projectName,
            "--template",
            "vercel",
            "--package-manager",
            packageManager,
            "--no-install",
            "--no-git",
            "--yes",
          ],
          { cwd: tmpDir, stdio: "ignore" }
        );
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0);
      await assert.rejects(access(path.join(tmpDir, projectName, ".npmrc")));
      await assert.rejects(access(path.join(tmpDir, projectName, "pnpm-workspace.yaml")));
      if (packageManager === "yarn") {
        // Yarn 2+ and Yarn 1 each get their own guardrails file.
        const berry = await readFile(path.join(tmpDir, projectName, ".yarnrc.yml"), "utf8");
        assert.match(berry, /^enableScripts: false$/m);
        assert.match(berry, /^npmMinimalAgeGate: "1d"$/m);
        const classic = await readFile(path.join(tmpDir, projectName, ".yarnrc"), "utf8");
        assert.match(classic, /^ignore-scripts true$/m);
      } else {
        await assert.rejects(access(path.join(tmpDir, projectName, ".yarnrc.yml")));
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }
});

test("every template Dockerfile pins its base images by digest", async () => {
  for (const template of ["node-basic", "bun-basic", "deno-basic", "cloudflare-worker", "vercel"]) {
    const dockerfile = await readFile(path.join(pkgRoot, "templates", template, "_Dockerfile"), "utf8");
    const args = [...dockerfile.matchAll(/^ARG ([A-Z_]+_IMAGE)=(\S+)$/gm)];
    assert.ok(args.length > 0, `${template} declares a base-image ARG`);
    for (const [, name, value] of args) {
      assert.match(value, /@sha256:[0-9a-f]{64}$/, `${template} ${name} must be digest-pinned`);
    }
    assert.doesNotMatch(dockerfile, /default is a floating tag/, `${template} has a stale comment`);
  }
});

test("the Bun image the scaffolder inserts matches bun-basic's pinned digest", async () => {
  const cli = await readFile(path.join(pkgRoot, "bin/create-daloy.mjs"), "utf8");
  const inserted = cli.match(/const BUN_IMAGE_PINNED =\s*"([^"]+)"/)?.[1];
  const dockerfile = await readFile(path.join(pkgRoot, "templates/bun-basic/_Dockerfile"), "utf8");
  const shipped = dockerfile.match(/^ARG BUN_IMAGE=(\S+)$/m)?.[1];
  assert.ok(inserted && shipped);
  assert.equal(inserted, shipped);
});

test("dot project target scaffolds into the current directory", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectDir = path.join(tmpDir, "dot-target");
  try {
    await mkdir(projectDir);
    const result = await runCreateDaloy(
      [
        ".",
        "--template",
        "node-basic",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--no-ci",
        "--no-deploy",
        "--yes",
      ],
      { cwd: projectDir }
    );
    assert.equal(result.exitCode, 0, result.output);

    const pkg = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
    assert.equal(pkg.name, "dot-target");
    await access(path.join(projectDir, "src/build-app.ts"));
    await assert.rejects(access(path.join(projectDir, "dot-target/package.json")));
    assert.doesNotMatch(result.output, /cd dot-target/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("dot project target still rejects a non-empty current directory without force", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectDir = path.join(tmpDir, "dot-non-empty");
  try {
    await mkdir(projectDir);
    await writeFile(path.join(projectDir, "existing.txt"), "keep me", "utf8");
    const result = await runCreateDaloy(
      [
        ".",
        "--template",
        "node-basic",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--no-ci",
        "--no-deploy",
        "--yes",
      ],
      { cwd: projectDir }
    );

    assert.equal(result.exitCode, 1, result.output);
    assert.match(result.output, /Directory \. is not empty/);
    await assert.rejects(access(path.join(projectDir, "package.json")));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci scaffolds hardened GitHub security files for pnpm projects", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "pnpm-ci";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--with-ci",
          "--code-owner",
          "@acme/security",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const projectDir = path.join(tmpDir, projectName);
    await access(path.join(projectDir, ".github/workflows/ci.yml"));
    await access(path.join(projectDir, ".github/workflows/deploy.yml"));
    await access(path.join(projectDir, ".github/workflows/vuln-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/osv-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/codeql.yml"));
    await access(path.join(projectDir, ".github/workflows/scorecard.yml"));
    await access(path.join(projectDir, ".github/workflows/zizmor.yml"));
    await access(path.join(projectDir, ".github/workflows/container-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/dast.yml"));
    await access(path.join(projectDir, ".github/workflows/opengrep.yml"));
    await access(path.join(projectDir, ".github/workflows/secret-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/eol-scan.yml"));
    await access(path.join(projectDir, ".github/dependabot.yml"));
    await access(path.join(projectDir, "SECURITY.md"));
    await access(path.join(projectDir, "scripts/verify-lockfile-sources.mjs"));
    await access(path.join(projectDir, "scripts/verify-runtime-eol.mjs"));

    // create-daloy scaffolds REST API services, not libraries. The npm
    // publish workflow is intentionally omitted so fork PRs cannot reach
    // `id-token: write` or any npm credential by accident.
    await assert.rejects(access(path.join(projectDir, ".github/workflows/release.yml")));

    const pkg = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
    assert.equal(pkg.scripts["verify:lockfile"], "node scripts/verify-lockfile-sources.mjs");
    assert.equal(pkg.scripts["verify:runtime-eol"], "node scripts/verify-runtime-eol.mjs");

    const ci = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /permissions:\s*\{\}/);
    assert.doesNotMatch(ci, /^\s*pull_request_target:/m);
    assert.doesNotMatch(ci, /cache:\s*pnpm/);
    assert.match(ci, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.match(ci, /pnpm verify:lockfile/);
    assert.match(ci, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(ci, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(ci, /pnpm\/action-setup@[0-9a-f]{40}\s+# v6/);
    assert.match(ci, /actions\/setup-node@[0-9a-f]{40}\s+# v6/);
    assert.doesNotMatch(ci, /__[A-Z_]+__/);

    const deploy = await readFile(path.join(projectDir, ".github/workflows/deploy.yml"), "utf8");
    assert.match(deploy, /on:\s*\n\s*workflow_dispatch:/);
    assert.match(deploy, /permissions:\s*\{\}/);
    assert.match(deploy, /environment:\s*\n\s*name:\s*production/);
    assert.match(deploy, /packages:\s*write/);
    assert.match(deploy, /id-token:\s*write/);
    assert.match(deploy, /docker login ghcr\.io/);
    assert.match(deploy, /docker build/);
    assert.match(deploy, /docker push/);
    // Image signing + SBOM attestation (Aikido container-security checklist).
    assert.match(deploy, /sigstore\/cosign-installer@[0-9a-f]{40}\s+# v4/);
    assert.match(deploy, /anchore\/sbom-action@[0-9a-f]{40}\s+# v0/);
    assert.match(deploy, /cosign sign --yes/);
    assert.match(deploy, /cosign attest --yes/);
    assert.match(deploy, /--type spdxjson/);
    assert.match(deploy, /IMAGE_DIGEST=/);
    assert.match(deploy, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(deploy, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(deploy, /pnpm verify:lockfile/);
    assert.match(deploy, /if: github\.ref == 'refs\/heads\/main' \|\| github\.ref_type == 'tag'/);
    assert.doesNotMatch(deploy, /pull_request_target/);
    assert.doesNotMatch(deploy, /__[A-Z_]+__/);

    const vulnScan = await readFile(
      path.join(projectDir, ".github/workflows/vuln-scan.yml"),
      "utf8"
    );
    assert.match(vulnScan, /name: Vuln scan/);
    assert.match(vulnScan, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.match(vulnScan, /pnpm audit --prod/);
    assert.match(vulnScan, /Audit full dependency tree \(advisory\)/);
    assert.match(vulnScan, /continue-on-error: true/);
    assert.match(vulnScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(vulnScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(vulnScan, /cron: "13 6 \* \* \*"/);
    assert.doesNotMatch(vulnScan, /__[A-Z_]+__/);

    // Second-source SCA gate (Aikido "SAST vs SCA" / npm-audit-guide).
    // OSV-Scanner is downloaded by pinned SHA-256 from the official
    // google/osv-scanner release — no third-party action wrapper.
    const osvScan = await readFile(path.join(projectDir, ".github/workflows/osv-scan.yml"), "utf8");
    assert.match(osvScan, /name: OSV scan/);
    assert.match(osvScan, /permissions:\s*\{\}/);
    assert.match(osvScan, /OSV_SCANNER_VERSION:/);
    assert.match(osvScan, /OSV_SCANNER_SHA256:\s*"[0-9a-f]{64}"/);
    assert.match(osvScan, /sha256sum --check --status/);
    assert.match(osvScan, /\.\/osv-scanner scan source --recursive/);
    assert.match(osvScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(osvScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(osvScan, /cron: "47 6 \* \* \*"/);
    assert.doesNotMatch(osvScan, /uses:\s*google\/osv-scanner-action/);

    const eolScan = await readFile(path.join(projectDir, ".github/workflows/eol-scan.yml"), "utf8");
    assert.match(eolScan, /name: EOL runtime scan/);
    assert.match(eolScan, /permissions:\s*\{\}/);
    assert.match(eolScan, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.match(eolScan, /pnpm verify:runtime-eol/);
    assert.match(eolScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(eolScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(eolScan, /cron: "21 8 \* \* \*"/);
    assert.doesNotMatch(eolScan, /__[A-Z_]+__/);

    const containerScan = await readFile(
      path.join(projectDir, ".github/workflows/container-scan.yml"),
      "utf8"
    );
    assert.match(containerScan, /hadolint\/hadolint-action@[0-9a-f]{40}\s+# v3/);
    assert.match(containerScan, /aquasecurity\/trivy-action@[0-9a-f]{40}\s+# v0/);
    assert.match(containerScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(containerScan, /scan-type: fs/);
    assert.match(containerScan, /image-ref: local\/app:scan/);
    // Pin check: surface unpinned `FROM` lines per Aikido x Root.io
    // 2026 "Harden your containers without the headaches".
    assert.match(containerScan, /Pin check \(FROM @sha256 digest\)/);
    assert.match(containerScan, /is not pinned to a @sha256/);
    // IaC misconfig coverage per Aikido's "IaC security scanning for
    // Terraform & Kubernetes misconfigurations" article — Trivy's
    // `misconfig` scanner runs on every PR alongside vuln + secret.
    assert.match(containerScan, /scanners: vuln,secret,misconfig/);
    assert.match(containerScan, /\*\*\/\*\.tf/);
    assert.match(containerScan, /k8s\/\*\*/);
    assert.doesNotMatch(containerScan, /__[A-Z_]+__/);

    const secretScan = await readFile(
      path.join(projectDir, ".github/workflows/secret-scan.yml"),
      "utf8"
    );
    // History-aware scan per Aikido "Secrets Detection: A Practical
    // Guide" — scan the working tree on every PR and the full git
    // history on a daily schedule.
    assert.match(secretScan, /name: Secret scan/);
    assert.match(secretScan, /permissions:\s*\{\}/);
    assert.match(secretScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(secretScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(secretScan, /persist-credentials: false/);
    assert.match(secretScan, /GITLEAKS_VERSION:/);
    assert.match(secretScan, /GITLEAKS_SHA256:\s*"[0-9a-f]{64}"/);
    assert.match(secretScan, /sha256sum --check --strict/);
    assert.match(secretScan, /gitleaks dir --no-banner --redact --verbose --exit-code 1/);
    assert.match(secretScan, /gitleaks git --no-banner --redact --verbose --exit-code 1/);
    assert.match(secretScan, /github\.event_name == 'schedule'/);
    assert.doesNotMatch(secretScan, /__[A-Z_]+__/);
    // No third-party action introduced just for secret scanning.
    assert.doesNotMatch(secretScan, /gitleaks\/gitleaks-action/);

    const dependabotConfig = await readFile(
      path.join(projectDir, ".github/dependabot.yml"),
      "utf8"
    );
    assert.match(dependabotConfig, /package-ecosystem: docker/);

    // Runtime hardening flags from the Aikido "Container Security — The
    // Dev Guide" mapping. The build-time controls (image scan, base
    // pin, non-root user) are tested above; this block guards the
    // runtime-side `docker run` / Compose flags the scaffolded
    // SECURITY.md prescribes so future edits cannot drop them.
    const scaffoldedSecurity = await readFile(path.join(projectDir, "SECURITY.md"), "utf8");
    assert.match(scaffoldedSecurity, /Runtime hardening/);
    assert.match(scaffoldedSecurity, /--read-only/);
    assert.match(scaffoldedSecurity, /--cap-drop=ALL/);
    assert.match(scaffoldedSecurity, /no-new-privileges:true/);
    assert.match(scaffoldedSecurity, /--pids-limit=256/);
    assert.match(scaffoldedSecurity, /--memory=512m/);
    assert.match(scaffoldedSecurity, /Never.*--privileged/);
    assert.match(scaffoldedSecurity, /container-security-guide/);

    const codeowners = await readFile(path.join(projectDir, ".github/CODEOWNERS"), "utf8");
    assert.match(codeowners, /\* @acme\/security/);
    assert.match(codeowners, /\/\.github\/workflows\/vuln-scan\.yml\s+@acme\/security/);
    assert.match(codeowners, /\/\.github\/workflows\/osv-scan\.yml\s+@acme\/security/);
    assert.doesNotMatch(codeowners, /release\.yml/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci keeps non-pnpm scaffolds clean while generating matching CI commands", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "npm-ci";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "npm",
          "--with-ci",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const projectDir = path.join(tmpDir, projectName);
    // npm keeps an engine-strict .npmrc (npm >= 12 floor) but no pnpm config.
    const npmrc = await readFile(path.join(projectDir, ".npmrc"), "utf8");
    assert.match(npmrc, /^engine-strict=true$/m);
    assert.doesNotMatch(npmrc, /minimum-release-age/);
    await assert.rejects(access(path.join(projectDir, "pnpm-workspace.yaml")));

    const pkg = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
    assert.equal(pkg.scripts.gen, "npm run gen:openapi && npm run gen:client");
    assert.equal(pkg.scripts["verify:lockfile"], "node scripts/verify-lockfile-sources.mjs");
    assert.equal(pkg.scripts["verify:runtime-eol"], "node scripts/verify-runtime-eol.mjs");

    const ci = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /npm ci --ignore-scripts/);
    assert.match(ci, /npm run verify:lockfile/);
    assert.match(ci, /npm run typecheck/);
    assert.match(ci, /npm test/);
    assert.doesNotMatch(ci, /pnpm\/action-setup/);
    assert.doesNotMatch(ci, /__[A-Z_]+__/);

    const eolScan = await readFile(path.join(projectDir, ".github/workflows/eol-scan.yml"), "utf8");
    assert.match(eolScan, /npm ci --ignore-scripts/);
    assert.match(eolScan, /npm run verify:runtime-eol/);
    assert.doesNotMatch(eolScan, /pnpm\/action-setup/);
    assert.doesNotMatch(eolScan, /__[A-Z_]+__/);

    const vulnScan = await readFile(
      path.join(projectDir, ".github/workflows/vuln-scan.yml"),
      "utf8"
    );
    assert.match(vulnScan, /npm ci --ignore-scripts/);
    assert.match(vulnScan, /npm audit --omit=dev/);
    assert.match(vulnScan, /Audit full dependency tree \(advisory\)/);
    assert.match(vulnScan, /run: npm audit/);
    assert.match(vulnScan, /continue-on-error: true/);
    assert.doesNotMatch(vulnScan, /pnpm\/action-setup/);
    assert.doesNotMatch(vulnScan, /__[A-Z_]+__/);

    const dockerfile = await readFile(path.join(projectDir, "Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY package\.json package-lock\.json\* npm-shrinkwrap\.json\* \./);
    assert.match(dockerfile, /RUN npm ci --ignore-scripts/);
    assert.match(dockerfile, /RUN npm run build/);
    assert.doesNotMatch(dockerfile, /pnpm install --frozen-lockfile --ignore-scripts/);

    const dockerignore = await readFile(path.join(projectDir, ".dockerignore"), "utf8");
    assert.match(dockerignore, /^\.npm\/$/m);
    assert.doesNotMatch(dockerignore, /^\.pnpm-store\/$/m);
    assert.doesNotMatch(dockerignore, /^package-lock\.json$/m);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Docker ignore scaffolding follows the selected yarn package manager", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "yarn-pm-dockerignore";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "yarn",
          "--no-ci",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const dockerfile = await readFile(path.join(tmpDir, projectName, "Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY package\.json yarn\.lock\* \./);
    assert.match(
      dockerfile,
      /RUN corepack enable && yarn install --frozen-lockfile --ignore-scripts/
    );

    const dockerignore = await readFile(path.join(tmpDir, projectName, ".dockerignore"), "utf8");
    assert.match(dockerignore, /^\.yarn\/cache\/$/m);
    assert.match(dockerignore, /^\.yarn\/unplugged\/$/m);
    assert.match(dockerignore, /^\.yarn\/build-state\.yml$/m);
    assert.match(dockerignore, /^\.yarn\/install-state\.gz$/m);
    assert.match(dockerignore, /^\.pnp\.\*$/m);
    assert.doesNotMatch(dockerignore, /^\.pnpm-store\/$/m);
    assert.doesNotMatch(dockerignore, /^yarn\.lock$/m);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Dockerfile scaffolding follows the selected bun package manager", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    for (const template of ["node-basic", "bun-basic"]) {
      const projectName = `bun-pm-docker-${template}`;
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            path.join(pkgRoot, "bin/create-daloy.mjs"),
            projectName,
            "--template",
            template,
            "--package-manager",
            "bun",
            "--no-ci",
            "--no-install",
            "--no-git",
            "--yes",
          ],
          { cwd: tmpDir, stdio: "ignore" }
        );
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0);

      const dockerfile = await readFile(path.join(tmpDir, projectName, "Dockerfile"), "utf8");
      assert.match(dockerfile, /^ARG BUN_IMAGE=oven\/bun:1-alpine@sha256:[0-9a-f]{64}$/m);
      assert.match(dockerfile, /^FROM \$\{BUN_IMAGE\} AS builder$/m);
      assert.match(dockerfile, /COPY package\.json bun\.lock\* bun\.lockb\* \./);
      assert.match(dockerfile, /RUN bun install --frozen-lockfile --ignore-scripts/);
      if (template === "node-basic") {
        assert.match(dockerfile, /RUN bun run build/);
        assert.match(dockerfile, /^FROM \$\{NODE_IMAGE\} AS runner$/m);
      } else {
        assert.doesNotMatch(dockerfile, /RUN bun run build/);
        assert.match(dockerfile, /^FROM \$\{BUN_IMAGE\} AS runner$/m);
      }
      assert.doesNotMatch(dockerfile, /pnpm install --frozen-lockfile --ignore-scripts/);

      const dockerignore = await readFile(path.join(tmpDir, projectName, ".dockerignore"), "utf8");
      assert.match(dockerignore, /^\.bun\/$/m);
      assert.doesNotMatch(dockerignore, /^\.pnpm-store\/$/m);
      assert.doesNotMatch(dockerignore, /^bun\.lockb?$/m);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci adds Bun runtime setup when bun-basic uses pnpm", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "bun-ci";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "bun-basic",
          "--package-manager",
          "pnpm",
          "--with-ci",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const ci = await readFile(path.join(tmpDir, projectName, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.match(ci, /oven-sh\/setup-bun@[0-9a-f]{40}\s+# v2/);
    assert.match(ci, /pnpm test/);
    assert.doesNotMatch(ci, /__[A-Z_]+__/);

    const deploy = await readFile(
      path.join(tmpDir, projectName, ".github/workflows/deploy.yml"),
      "utf8"
    );
    assert.match(deploy, /packages:\s*write/);
    assert.match(deploy, /docker build/);
    assert.doesNotMatch(deploy, /__[A-Z_]+__/);

    const dockerfile = await readFile(path.join(tmpDir, projectName, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^FROM \$\{NODE_IMAGE\} AS builder$/m);
    assert.match(dockerfile, /^FROM \$\{BUN_IMAGE\} AS runner$/m);
    assert.match(dockerfile, /pnpm install --frozen-lockfile --ignore-scripts/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci --no-deploy keeps the security bundle but omits deploy.yml", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "ci-no-deploy";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "npm",
          "--with-ci",
          "--no-deploy",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const projectDir = path.join(tmpDir, projectName);
    await access(path.join(projectDir, ".github/workflows/ci.yml"));
    await assert.rejects(access(path.join(projectDir, ".github/workflows/deploy.yml")));
    await access(path.join(projectDir, ".github/CODEOWNERS"));
    await access(path.join(projectDir, "SECURITY.md"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-deploy --no-ci scaffolds deploy.yml without the rest of the security bundle", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "deploy-only";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "npm",
          "--with-deploy",
          "--no-ci",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const projectDir = path.join(tmpDir, projectName);
    await access(path.join(projectDir, ".github/workflows/deploy.yml"));
    await assert.rejects(access(path.join(projectDir, ".github/workflows/ci.yml")));
    await assert.rejects(access(path.join(projectDir, ".github/workflows/secret-scan.yml")));
    await assert.rejects(access(path.join(projectDir, ".github/workflows/eol-scan.yml")));
    await assert.rejects(access(path.join(projectDir, ".github/CODEOWNERS")));
    await assert.rejects(access(path.join(projectDir, ".github/dependabot.yml")));
    await assert.rejects(access(path.join(projectDir, "SECURITY.md")));
    await assert.rejects(access(path.join(projectDir, "scripts/verify-lockfile-sources.mjs")));
    await assert.rejects(access(path.join(projectDir, "scripts/verify-runtime-eol.mjs")));

    const pkg = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
    assert.equal(pkg.scripts["verify:lockfile"], undefined);
    assert.equal(pkg.scripts["verify:runtime-eol"], undefined);

    // In deploy-only mode the verify:lockfile script does not exist on disk,
    // so the deploy workflow must omit the corresponding step rather than
    // fail fast on a missing file. The ref guard still applies.
    const deploy = await readFile(path.join(projectDir, ".github/workflows/deploy.yml"), "utf8");
    assert.doesNotMatch(deploy, /verify:lockfile/);
    assert.match(deploy, /if: github\.ref == 'refs\/heads\/main' \|\| github\.ref_type == 'tag'/);
    assert.doesNotMatch(deploy, /__[A-Z_]+__/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci composes with --minimal and rejects an invalid --code-owner", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const okProject = "ci-minimal";
  const badProject = "ci-bad-owner";
  try {
    // Happy path: --with-ci + --minimal should still produce hardened CI plus a
    // stripped scaffold with no leftover sentinel comments.
    const okExit = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          okProject,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--with-ci",
          "--minimal",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(okExit, 0);
    const projectDir = path.join(tmpDir, okProject);
    const ci = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.doesNotMatch(ci, /__[A-Z_]+__/);
    const buildApp = await readFile(path.join(projectDir, "src/build-app.ts"), "utf8");
    assert.doesNotMatch(buildApp, /\/books\/:id/);
    assert.doesNotMatch(buildApp, /daloy-minimal:strip-/);
    assert.match(buildApp, /\/healthz/);

    // Unhappy path: an obviously broken --code-owner must fail fast and not
    // leave a half-finished project on disk that would silently land in CI.
    const badExit = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          badProject,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--with-ci",
          "--code-owner",
          "not a handle",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.notEqual(badExit, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci emits one Bun audit step when Bun is the package manager", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "bun-audit-ci";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "bun-basic",
          "--package-manager",
          "bun",
          "--with-ci",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const vulnScan = await readFile(
      path.join(tmpDir, projectName, ".github/workflows/vuln-scan.yml"),
      "utf8"
    );
    assert.match(vulnScan, /oven-sh\/setup-bun@[0-9a-f]{40}\s+# v2/);
    assert.match(vulnScan, /bun install --frozen-lockfile --ignore-scripts/);
    assert.match(vulnScan, /Audit dependencies \(blocking\)/);
    assert.match(vulnScan, /run: bun audit/);
    assert.doesNotMatch(vulnScan, /Audit full dependency tree \(advisory\)/);
    assert.doesNotMatch(vulnScan, /__[A-Z_]+__/);

    const pkg = JSON.parse(await readFile(path.join(tmpDir, projectName, "package.json"), "utf8"));
    assert.equal(pkg.scripts["verify:runtime-eol"], "bun scripts/verify-runtime-eol.mjs");

    const eolScan = await readFile(
      path.join(tmpDir, projectName, ".github/workflows/eol-scan.yml"),
      "utf8"
    );
    assert.match(eolScan, /oven-sh\/setup-bun@[0-9a-f]{40}\s+# v2/);
    assert.match(eolScan, /bun install --frozen-lockfile --ignore-scripts/);
    assert.match(eolScan, /bun run verify:runtime-eol/);
    assert.doesNotMatch(eolScan, /__[A-Z_]+__/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci scaffolds runtime-native security files for deno-basic", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "deno-ci";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "deno-basic",
          "--with-ci",
          "--code-owner=@acme/security",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);

    const projectDir = path.join(tmpDir, projectName);
    await assert.rejects(access(path.join(projectDir, "package.json")));
    await assert.rejects(access(path.join(projectDir, ".github/workflows/release.yml")));
    await access(path.join(projectDir, ".github/workflows/deploy.yml"));
    await assert.rejects(access(path.join(projectDir, "scripts/verify-lockfile-sources.mjs")));
    await access(path.join(projectDir, ".github/workflows/container-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/osv-scan.yml"));
    await access(path.join(projectDir, ".github/workflows/eol-scan.yml"));
    await access(path.join(projectDir, "scripts/verify-runtime-eol.mjs"));

    const denoJson = JSON.parse(await readFile(path.join(projectDir, "deno.json"), "utf8"));
    assert.equal(
      denoJson.tasks["verify:runtime-eol"],
      "deno run --allow-read --allow-net=endoflife.date scripts/verify-runtime-eol.mjs"
    );

    const ci = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /denoland\/setup-deno@[0-9a-f]{40}\s+# v2\.0\.4/);
    assert.match(ci, /deno task typecheck/);
    assert.match(ci, /deno task test/);
    assert.doesNotMatch(ci, /pull_request_target/);

    // Second-source SCA gate for the Deno scaffold (Aikido "SAST vs
    // SCA"). Deno has no `audit` built in, so OSV-Scanner is the only
    // scheduled SCA layer covering `deno.lock`.
    const osvScan = await readFile(path.join(projectDir, ".github/workflows/osv-scan.yml"), "utf8");
    assert.match(osvScan, /name: OSV scan/);
    assert.match(osvScan, /permissions:\s*\{\}/);
    assert.match(osvScan, /OSV_SCANNER_VERSION:/);
    assert.match(osvScan, /OSV_SCANNER_SHA256:\s*"[0-9a-f]{64}"/);
    assert.match(osvScan, /sha256sum --check --status/);
    assert.match(osvScan, /--lockfile=deno\.lock/);
    assert.match(osvScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(osvScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(osvScan, /cron: "47 6 \* \* \*"/);
    assert.doesNotMatch(osvScan, /uses:\s*google\/osv-scanner-action/);

    const eolScan = await readFile(path.join(projectDir, ".github/workflows/eol-scan.yml"), "utf8");
    assert.match(eolScan, /name: EOL runtime scan/);
    assert.match(eolScan, /permissions:\s*\{\}/);
    assert.match(eolScan, /denoland\/setup-deno@[0-9a-f]{40}\s+# v2\.0\.4/);
    assert.match(eolScan, /deno task verify:runtime-eol/);
    assert.match(eolScan, /step-security\/harden-runner@[0-9a-f]{40}\s+# v2/);
    assert.match(eolScan, /actions\/checkout@[0-9a-f]{40}\s+# v7/);
    assert.match(eolScan, /cron: "21 8 \* \* \*"/);
    assert.doesNotMatch(eolScan, /__[A-Z_]+__/);

    const dependabot = await readFile(path.join(projectDir, ".github/dependabot.yml"), "utf8");
    assert.match(dependabot, /package-ecosystem: github-actions/);
    assert.match(dependabot, /package-ecosystem: docker/);
    assert.doesNotMatch(dependabot, /package-ecosystem: npm/);

    const containerScan = await readFile(
      path.join(projectDir, ".github/workflows/container-scan.yml"),
      "utf8"
    );
    assert.match(containerScan, /DENO_IMAGE=denoland\/deno:alpine@sha256:<digest>/);
    assert.match(containerScan, /aquasecurity\/trivy-action@[0-9a-f]{40}\s+# v0/);
    // IaC misconfig coverage per Aikido's "IaC security scanning for
    // Terraform & Kubernetes misconfigurations" article.
    assert.match(containerScan, /scanners: vuln,secret,misconfig/);
    assert.match(containerScan, /\*\*\/\*\.tf/);
    assert.match(containerScan, /k8s\/\*\*/);

    const deploy = await readFile(path.join(projectDir, ".github/workflows/deploy.yml"), "utf8");
    assert.match(deploy, /on:\s*\n\s*workflow_dispatch:/);
    assert.match(deploy, /packages:\s*write/);
    assert.match(deploy, /id-token:\s*write/);
    assert.match(deploy, /denoland\/setup-deno@[0-9a-f]{40}\s+# v2\.0\.4/);
    assert.match(deploy, /docker login ghcr\.io/);
    assert.match(deploy, /sigstore\/cosign-installer@[0-9a-f]{40}\s+# v4/);
    assert.match(deploy, /anchore\/sbom-action@[0-9a-f]{40}\s+# v0/);
    assert.match(deploy, /cosign sign --yes/);
    assert.match(deploy, /cosign attest --yes/);
    assert.match(deploy, /if: github\.ref == 'refs\/heads\/main' \|\| github\.ref_type == 'tag'/);
    assert.doesNotMatch(deploy, /__[A-Z_]+__/);

    const codeowners = await readFile(path.join(projectDir, ".github/CODEOWNERS"), "utf8");
    assert.match(codeowners, /\* @acme\/security/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("npm scaffold rewrites pnpm-prefixed scripts so `npm run gen` works", async () => {
  // The node-basic template intentionally authors scripts with `pnpm <sub>`
  // because pnpm is the recommended manager. When a user opts into npm we
  // must rewrite those calls or `npm run gen` falls over with
  // `pnpm: command not found`.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "npm-gen";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "npm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const pkg = JSON.parse(await readFile(path.join(tmpDir, projectName, "package.json"), "utf8"));
    assert.equal(pkg.scripts.gen, "npm run gen:openapi && npm run gen:client");
    assert.equal(pkg.scripts.audit, "npm audit --prod");
    // Sanity: scripts that don't reference pnpm must remain untouched.
    assert.equal(pkg.scripts.dev, "daloy dev");

    const readme = await readFile(path.join(tmpDir, projectName, "README.md"), "utf8");
    assert.match(readme, /npm install/);
    assert.match(readme, /npm run dev/);
    assert.match(readme, /npm run gen/);
    assert.match(readme, /npm run build/);
    assert.doesNotMatch(readme, /pnpm/);
    assert.doesNotMatch(readme, /Hardened `\.npmrc`/);

    const agents = await readFile(path.join(tmpDir, projectName, "AGENTS.md"), "utf8");
    assert.match(agents, /Package manager: npm\./);
    assert.match(agents, /npm run dev/);
    assert.match(agents, /npm run typecheck/);
    assert.match(agents, /npm test/);
    assert.match(agents, /npm run gen/);
    assert.doesNotMatch(agents, /pnpm/);

    const skill = await readFile(
      path.join(tmpDir, projectName, ".agents/skills/daloyjs-best-practices/SKILL.md"),
      "utf8"
    );
    assert.match(skill, /npm run gen/);
    assert.match(skill, /npm run gen:openapi/);
    assert.match(skill, /npm run gen:client/);
    assert.match(skill, /npm run typecheck/);
    assert.match(skill, /npm test/);
    assert.match(skill, /npm install <package>/);
    assert.doesNotMatch(skill, /pnpm/);
    assert.doesNotMatch(skill, /hardened `\.npmrc`/i);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--with-ci scaffolds provider-specific deploy starters for edge adapters", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    const cases = [
      {
        projectName: "vercel-deploy",
        template: "vercel",
        packageManager: "npm",
        expected: [/npx vercel deploy --prod --yes --token/, /VERCEL_TOKEN/, /VERCEL_PROJECT_ID/],
      },
      {
        projectName: "cloudflare-deploy",
        template: "cloudflare-worker",
        packageManager: "pnpm",
        expected: [/pnpm exec wrangler deploy/, /CLOUDFLARE_API_TOKEN/, /CLOUDFLARE_ACCOUNT_ID/],
      },
    ];

    for (const testCase of cases) {
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            path.join(pkgRoot, "bin/create-daloy.mjs"),
            testCase.projectName,
            "--template",
            testCase.template,
            "--package-manager",
            testCase.packageManager,
            "--with-ci",
            "--no-install",
            "--no-git",
            "--yes",
          ],
          { cwd: tmpDir, stdio: "ignore" }
        );
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0);

      const deploy = await readFile(
        path.join(tmpDir, testCase.projectName, ".github/workflows/deploy.yml"),
        "utf8"
      );
      assert.match(deploy, /on:\s*\n\s*workflow_dispatch:/);
      assert.match(deploy, /environment:\s*\n\s*name:\s*production/);
      assert.match(deploy, /if: github\.ref == 'refs\/heads\/main' \|\| github\.ref_type == 'tag'/);
      assert.match(deploy, /verify:lockfile/);
      for (const expected of testCase.expected) {
        assert.match(deploy, expected);
      }
      assert.doesNotMatch(deploy, /packages:\s*write/);
      assert.doesNotMatch(deploy, /__[A-Z_]+__/);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("pnpm scaffold leaves pnpm-prefixed scripts untouched", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "pnpm-gen";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const pkg = JSON.parse(await readFile(path.join(tmpDir, projectName, "package.json"), "utf8"));
    assert.equal(pkg.scripts.gen, "pnpm gen:openapi && pnpm gen:client");
    assert.equal(pkg.scripts.audit, "pnpm audit --prod");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("bun-basic template ships secure defaults and a Bun adapter entry", async () => {
  const buildApp = await readFile(
    path.join(pkgRoot, "templates/bun-basic/src/build-app.ts"),
    "utf8"
  );
  // Same secure defaults as node-basic.
  assert.match(buildApp, /requestId\(\)/);
  assert.match(buildApp, /secureHeaders\(\)/);
  assert.match(buildApp, /rateLimit\(/);
  // Health route preserves the literal types so codegen sees ok: true.
  assert.match(buildApp, /body:\s*\{ ok: true as const, runtime: "bun" as const \}/);
  // The buildApp factory must not import the Bun adapter.
  assert.doesNotMatch(buildApp, /from\s+"@daloyjs\/core\/bun"/);

  const indexFile = await readFile(path.join(pkgRoot, "templates/bun-basic/src/index.ts"), "utf8");
  assert.match(indexFile, /from\s+"@daloyjs\/core\/bun"/);
  assert.match(indexFile, /\bserve\s*\(\s*app\b/);
  // Regression guard: Bun auto-starts a server from any module whose default
  // export has a `fetch` method, which collides with the explicit serve() call
  // on the same port (EADDRINUSE) and crashes on startup. The Bun entrypoint
  // must never re-export the app as a default export.
  assert.doesNotMatch(indexFile, /export\s+default\b/);

  const pkg = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/bun-basic/package.json"), "utf8")
  );
  assert.equal(pkg.scripts.dev, "daloy dev --runtime bun");
  assert.equal(pkg.scripts.test, "bun test");
});

test("deno-basic template ships a runtime-native scaffold", async () => {
  const buildApp = await readFile(
    path.join(pkgRoot, "templates/deno-basic/src/build-app.ts"),
    "utf8"
  );
  assert.match(buildApp, /requestId\(\)/);
  assert.match(buildApp, /secureHeaders\(\)/);
  assert.match(buildApp, /body:\s*\{ ok: true as const, runtime: "deno" as const \}/);
  // Factory must not import the Deno adapter.
  assert.doesNotMatch(buildApp, /from\s+"@daloyjs\/core\/deno"/);

  const main = await readFile(path.join(pkgRoot, "templates/deno-basic/src/main.ts"), "utf8");
  assert.match(main, /from\s+"@daloyjs\/core\/deno"/);
  assert.match(main, /\bserve\s*\(\s*app\b/);

  const denoJson = JSON.parse(
    await readFile(path.join(pkgRoot, "templates/deno-basic/deno.json"), "utf8")
  );
  // The dev task is the positive development signal that unlocks 5xx detail;
  // `start` must not set it, so deploys redact by default.
  assert.match(denoJson.tasks.dev, /^DENO_ENV=development deno run.*--watch src\/main\.ts$/);
  assert.doesNotMatch(denoJson.tasks.start, /DENO_ENV=/);
  const denoBuildApp = await readFile(
    path.join(pkgRoot, "templates/deno-basic/src/build-app.ts"),
    "utf8"
  );
  assert.match(denoBuildApp, /denoEnv === "development" \? \{ env: "development" as const \}/);
  assert.match(denoJson.tasks.test, /^deno test\b/);
  // Derived from the published core version rather than hardcoded. Hardcoding
  // is what let this template fall a full release behind: through the entire
  // rc.6 cycle both the template and these assertions sat on rc.5, so the test
  // kept the drift in sync instead of catching it. Deriving the expectation
  // means a missed release bump fails here instead of shipping.
  //
  // One exception, by design: deno.lock can only lock a version the registry
  // already serves, and npm, JSR, and create-daloy publish in the same tag run.
  // So the template may trail by exactly ONE release (it moves up in a
  // follow-up commit after npm publishes). Anything older still fails.
  const allowed = await denoTemplateAllowedVersions();
  // deno-basic loads core from npm (the package every other template uses),
  // so it keeps working whatever happens to JSR hosting.
  const pinned = /^npm:@daloyjs\/core@\^([^/]+)$/.exec(denoJson.imports["@daloyjs/core"] ?? "")?.[1];
  assert.ok(
    pinned && allowed.includes(pinned),
    `deno-basic must pin the current core version or the one before it (${allowed.join(" or ")}); got ${pinned}`
  );
  for (const suffix of ["", "/banner", "/contract", "/deno", "/openapi"]) {
    const specifier = `@daloyjs/core${suffix}`;
    assert.equal(
      denoJson.imports[specifier],
      `npm:@daloyjs/core@^${pinned}${suffix}`,
      `deno-basic deno.json must pin every @daloyjs/core subpath to the same version (${pinned})`
    );
  }
});

/**
 * Versions the deno-basic template may pin: the current core version and the
 * previous release (the first two `## [X.Y.Z]` headings in CHANGELOG.md).
 */
async function denoTemplateAllowedVersions() {
  const coreVersion = JSON.parse(
    await readFile(path.join(pkgRoot, "../../package.json"), "utf8")
  ).version;
  const changelog = await readFile(path.join(pkgRoot, "../../CHANGELOG.md"), "utf8");
  const released = [...changelog.matchAll(/^## \[(\d+\.\d+\.\d+)\] - /gm)].map((m) => m[1]);
  // The current release plus the two before it. deno.lock can only lock a
  // version that is 24 hours old (the template's own minimumDependencyAge), so
  // when two releases ship within a day the template trails by two until the
  // newer one ages. Owner decision, 2026-11-12: release anyway, never bypass
  // the cooldown. Bump the template as soon as the version is old enough.
  const previous = released.filter((v) => v !== coreVersion).slice(0, 2);
  return [coreVersion, ...previous];
}

test("npm templates pin @daloyjs/core to the current release version", async () => {
  // The companion guard to the deno-basic check above: nothing asserted these
  // four at all, so a release that bumped the core version but missed a
  // template would scaffold projects against a stale peer with no test failure.
  const coreVersion = JSON.parse(
    await readFile(path.join(pkgRoot, "../../package.json"), "utf8")
  ).version;
  for (const template of ["node-basic", "bun-basic", "vercel", "cloudflare-worker"]) {
    const pkg = JSON.parse(
      await readFile(path.join(pkgRoot, "templates", template, "package.json"), "utf8")
    );
    assert.equal(
      pkg.dependencies?.["@daloyjs/core"],
      `^${coreVersion}`,
      `${template}/package.json must pin @daloyjs/core to ^${coreVersion}`
    );
  }
});

test("server templates ship deploy-portable proxy + OpenAPI server defaults", async () => {
  // Every long-running server template must boot cleanly behind a PaaS edge
  // proxy (Railway/Render/Fly/Heroku) without 500ing on the framework's
  // unconfigured-proxy boot guard, and must advertise the deployed origin to
  // the Scalar "Try it" panel instead of localhost. Both are driven by env so
  // the same template stays correct across platforms — and the proxy posture
  // stays a conscious opt-in (the secure default is preserved when unset).
  for (const template of ["node-basic", "bun-basic", "deno-basic"]) {
    const buildApp = await readFile(
      path.join(pkgRoot, `templates/${template}/src/build-app.ts`),
      "utf8"
    );

    // Reverse-proxy posture is opt-in via TRUST_PROXY_HOPS, not hardcoded.
    assert.match(
      buildApp,
      /TRUST_PROXY_HOPS/,
      `${template} must expose the TRUST_PROXY_HOPS proxy-posture knob`
    );
    assert.match(
      buildApp,
      /behindProxy:\s*\{\s*hops:\s*Number\(/,
      `${template} must derive behindProxy.hops from the env (not a literal)`
    );
    // A hardcoded numeric hop count would bake in a platform-specific,
    // security-sensitive assumption and weaken the secure default.
    assert.doesNotMatch(
      buildApp,
      /behindProxy:\s*\{\s*hops:\s*\d/,
      `${template} must not hardcode behindProxy.hops`
    );
    assert.doesNotMatch(
      buildApp,
      /behindProxy:\s*true/,
      `${template} must not blanket-trust forwarded headers`
    );

    // OpenAPI `servers` must NOT be hardcoded to localhost — that breaks the
    // Scalar "Try it" panel under the connect-src 'self' CSP once deployed
    // (Railway, Deno Deploy, etc.). The templates omit `servers` by default so
    // Scalar uses the docs origin, and only pin one when PUBLIC_URL is set.
    assert.doesNotMatch(
      buildApp,
      /servers:\s*\[\s*\{\s*url:\s*[`'"]http:\/\/localhost/,
      `${template} must not hardcode a localhost OpenAPI server URL`
    );
    assert.match(
      buildApp,
      /PUBLIC_URL/,
      `${template} must allow pinning the OpenAPI server URL via PUBLIC_URL`
    );
  }
});

test("jsr package exports cover the Deno template surface", async () => {
  const jsrConfig = JSON.parse(await readFile(path.join(pkgRoot, "..", "..", "jsr.json"), "utf8"));
  assert.equal(jsrConfig.exports["."], "./src/index.ts");
  assert.equal(jsrConfig.exports["./deno"], "./src/adapters/deno.ts");
  assert.equal(jsrConfig.exports["./banner"], "./src/banner.ts");
  assert.equal(jsrConfig.exports["./openapi"], "./src/openapi.ts");
});

test("--list-templates includes the new bun-basic and deno-basic options", async () => {
  const out = await new Promise((resolve) => {
    let buf = "";
    const proc = spawn(
      process.execPath,
      [path.join(pkgRoot, "bin/create-daloy.mjs"), "--list-templates"],
      { stdio: ["ignore", "pipe", "ignore"] }
    );
    proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
    proc.on("exit", () => resolve(buf));
    proc.on("error", () => resolve(buf));
  });
  assert.match(out, /bun-basic/);
  assert.match(out, /deno-basic/);
});

test("--help documents the create flow across package managers", async () => {
  const out = await new Promise((resolve) => {
    let buf = "";
    const proc = spawn(process.execPath, [path.join(pkgRoot, "bin/create-daloy.mjs"), "--help"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
    proc.on("exit", () => resolve(buf));
    proc.on("error", () => resolve(buf));
  });
  assert.match(out, /pnpm create daloy@latest/);
  assert.match(out, /npm\s+create daloy@latest/);
  assert.match(out, /yarn create daloy/);
  assert.match(out, /bun\s+create daloy/);
  assert.match(out, /--package-manager <pm>.*pnpm \| npm \| yarn \| bun/);
  assert.match(out, /--minimal/);
  assert.match(out, /--with-ci/);
  assert.match(out, /--code-owner/);
  assert.match(out, /https:\/\/daloyjs\.dev\/docs/);
});

test("create-daloy rejects unknown template and package manager values", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    const badTemplate = await runCreateDaloy(
      [
        "bad-template",
        "--template",
        "rails",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--yes",
      ],
      { cwd: tmpDir }
    );
    assert.notEqual(badTemplate.exitCode, 0);
    assert.match(badTemplate.output, /Unknown template "rails"/);
    await assert.rejects(access(path.join(tmpDir, "bad-template")));

    const badPackageManager = await runCreateDaloy(
      [
        "bad-pm",
        "--template",
        "node-basic",
        "--package-manager",
        "pip",
        "--no-install",
        "--no-git",
        "--yes",
      ],
      { cwd: tmpDir }
    );
    assert.notEqual(badPackageManager.exitCode, 0);
    assert.match(badPackageManager.output, /Unknown --package-manager "pip"/);
    await assert.rejects(access(path.join(tmpDir, "bad-pm")));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("create-daloy rejects invalid project names and unknown arguments", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    const badName = await runCreateDaloy(
      [
        "Bad Name",
        "--template",
        "node-basic",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--yes",
      ],
      { cwd: tmpDir }
    );
    assert.notEqual(badName.exitCode, 0);
    assert.match(badName.output, /valid npm package name/);

    const unknownArg = await runCreateDaloy(["--definitely-unknown"], { cwd: tmpDir });
    assert.notEqual(unknownArg.exitCode, 0);
    assert.match(unknownArg.output, /Unknown argument: --definitely-unknown/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("create-daloy refuses to overwrite a non-empty directory without force", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "occupied";
  try {
    await mkdir(path.join(tmpDir, projectName));
    await writeFile(path.join(tmpDir, projectName, "README.md"), "existing\n");

    const result = await runCreateDaloy(
      [
        projectName,
        "--template",
        "node-basic",
        "--package-manager",
        "pnpm",
        "--no-install",
        "--no-git",
        "--yes",
      ],
      { cwd: tmpDir }
    );
    assert.notEqual(result.exitCode, 0);
    assert.match(result.output, /Directory occupied is not empty/);
    assert.equal(await readFile(path.join(tmpDir, projectName, "README.md"), "utf8"), "existing\n");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("non-interactive scaffold output includes the polished completion summary", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "pretty-summary";
  try {
    const out = await new Promise((resolve) => {
      let buf = "";
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"] }
      );
      proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
      proc.stderr.on("data", (chunk) => (buf += chunk.toString()));
      proc.on("exit", () => resolve(buf));
      proc.on("error", () => resolve(buf));
    });
    assert.match(out, /DaloyJS/);
    assert.match(out, /The runtime-portable framework with supply-chain-aware defaults/);
    assert.match(out, /Scaffolding your project/);
    assert.match(out, /Your DaloyJS project is ready!/);
    assert.match(out, /Next steps/);
    assert.match(out, new RegExp(`cd ${projectName}`));
    assert.match(out, /pnpm install/);
    assert.match(out, /pnpm run dev/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("summary surfaces install links for runtime + package manager missing from PATH", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "needs-tools";
  try {
    // An empty PATH makes every tool probe miss, so the heads-up block renders
    // deterministically regardless of what the CI runner has installed. The
    // CLI itself still runs because process.execPath is an absolute node path.
    const out = await new Promise((resolve) => {
      let buf = "";
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        {
          cwd: tmpDir,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PATH: "", Path: "" },
        }
      );
      proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
      proc.stderr.on("data", (chunk) => (buf += chunk.toString()));
      proc.on("exit", () => resolve(buf));
      proc.on("error", () => resolve(buf));
    });
    assert.match(out, /Install these to run the commands above/);
    assert.match(out, /https:\/\/nodejs\.org/);
    assert.match(out, /https:\/\/pnpm\.io\/installation/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("a missing package manager skips the install attempt with an install link", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "missing-pm";
  try {
    // Force pnpm to look absent (empty PATH) while asking to install. The CLI
    // must refuse to spawn a doomed `pnpm install` and point at the install
    // guide instead of failing later with "command not found".
    const out = await new Promise((resolve) => {
      let buf = "";
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--install",
          "--no-git",
          "--yes",
        ],
        {
          cwd: tmpDir,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, PATH: "", Path: "" },
        }
      );
      proc.stdout.on("data", (chunk) => (buf += chunk.toString()));
      proc.stderr.on("data", (chunk) => (buf += chunk.toString()));
      proc.on("exit", () => resolve(buf));
      proc.on("error", () => resolve(buf));
    });
    assert.match(out, /pnpm is not installed; skipping dependency install/);
    assert.match(out, /https:\/\/pnpm\.io\/installation/);
    // The scaffold still completes successfully.
    assert.match(out, /Your DaloyJS project is ready!/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--minimal strips books + docs sentinel blocks from node-basic", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "minimal-node";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--minimal",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const buildApp = await readFile(path.join(tmpDir, projectName, "src/build-app.ts"), "utf8");
    // Books and Swagger/OpenAPI demo routes should be gone.
    assert.doesNotMatch(buildApp, /\/books\/:id/);
    assert.doesNotMatch(buildApp, /\/openapi\.json/);
    assert.doesNotMatch(buildApp, /\/docs/);
    assert.doesNotMatch(buildApp, /daloy-minimal:strip-/);
    // Health route must stay.
    assert.match(buildApp, /\/healthz/);

    const indexFile = await readFile(path.join(tmpDir, projectName, "src/index.ts"), "utf8");
    assert.doesNotMatch(indexFile, /Swagger UI/);
    assert.doesNotMatch(indexFile, /daloy-minimal:strip-/);
    assert.match(indexFile, /label: "Health"/);

    const readme = await readFile(path.join(tmpDir, projectName, "README.md"), "utf8");
    assert.doesNotMatch(readme, /\/books\/1/);
    assert.doesNotMatch(readme, /localhost:3000\/docs/);
    assert.doesNotMatch(readme, /localhost:3000\/openapi\.json/);
    assert.doesNotMatch(readme, /daloy-minimal:strip-/);
    assert.match(readme, /\/healthz/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--minimal also trims the bun-basic and deno-basic templates", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    for (const template of ["bun-basic", "deno-basic"]) {
      const projectName = `minimal-${template}`;
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(
          process.execPath,
          [
            path.join(pkgRoot, "bin/create-daloy.mjs"),
            projectName,
            "--template",
            template,
            "--minimal",
            "--no-install",
            "--no-git",
            "--yes",
          ],
          { cwd: tmpDir, stdio: "ignore" }
        );
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0, `scaffolding ${template} with --minimal should succeed`);
      const buildApp = await readFile(path.join(tmpDir, projectName, "src/build-app.ts"), "utf8");
      assert.doesNotMatch(buildApp, /\/books\/:id/, `${template} should drop books with --minimal`);
      assert.doesNotMatch(
        buildApp,
        /daloy-minimal:strip-/,
        `${template} should remove sentinel comments`
      );
      assert.match(buildApp, /\/healthz/, `${template} should keep healthz with --minimal`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("deno-basic scaffold skips package.json patching and never invokes a Node package manager", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "deno-runtime";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        // No --package-manager flag and no --no-install — the CLI must default
        // safely for runtime-only templates.
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "deno-basic",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    // No package.json should have been written.
    await assert.rejects(access(path.join(tmpDir, projectName, "package.json")));
    // The deno.json must arrive verbatim with the project's import map.
    const denoJson = JSON.parse(
      await readFile(path.join(tmpDir, projectName, "deno.json"), "utf8")
    );
    assert.ok(denoJson.tasks.dev);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("non-minimal scaffolds keep sentinel comments (so --minimal stays opt-in)", async () => {
  // The sentinels are plain `// daloy-minimal:strip-*` comments. They must
  // survive a default scaffold so a developer can run `--minimal` later
  // by re-scaffolding without a separate flag spec.
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "keep-sentinels";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-install",
          "--no-git",
          "--yes",
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    const buildApp = await readFile(path.join(tmpDir, projectName, "src/build-app.ts"), "utf8");
    assert.match(buildApp, /daloy-minimal:strip-start books/);
    assert.match(buildApp, /daloy-minimal:strip-end docs/);
    assert.match(buildApp, /\/books\/:id/);
    assert.match(buildApp, /\/openapi\.json/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("every template ships AGENTS.md and SKILL.md helper files for AI coding agents", async () => {
  // Both files are an open convention (AGENTS.md and agent skills).
  // Keeping them in every template means a freshly
  // scaffolded project gives Copilot/Claude/Cursor/etc. immediate context
  // without the user having to write anything.
  //
  // SKILL.md lives at `.agents/skills/daloyjs-best-practices/SKILL.md` so it
  // follows the open `agents/skills` directory convention. Templates author
  // it as `_agents/...` so npm pack does not drop the dotfolder on publish.
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"];
  for (const template of templates) {
    // Normalize CRLF -> LF so the byte-budget assertion below measures the
    // canonical committed content length, not the extra `\r` bytes a Windows
    // checkout (core.autocrlf=true) adds. This matches what Linux CI measures.
    const agents = (
      await readFile(path.join(pkgRoot, "templates", template, "AGENTS.md"), "utf8")
    ).replace(/\r\n/g, "\n");
    const skill = (
      await readFile(
        path.join(pkgRoot, "templates", template, "_agents/skills/daloyjs-best-practices/SKILL.md"),
        "utf8"
      )
    ).replace(/\r\n/g, "\n");

    // AGENTS.md is a curated summary that links to SKILL.md. Keep it under
    // ~6KB so it stays inside common agent instruction-context budgets while
    // still carrying enough best-practice content to be useful on its own.
    assert.ok(
      agents.length < 6000,
      `${template} AGENTS.md should stay under 6KB (was ${agents.length} bytes)`
    );
    assert.match(
      agents,
      /\.agents\/skills\/daloyjs-best-practices\/SKILL\.md/,
      `${template} AGENTS.md should link to the new SKILL.md path`
    );
    assert.match(agents, /DaloyJS/, `${template} AGENTS.md should describe the project`);
    // Background jobs ship in @daloyjs/core 1.3.0: the AGENTS.md tripwire
    // routes durable side effects to `app.useJobs`, and the skill carries
    // the full pattern (enqueue-after-commit, at-least-once + idempotency).
    assert.match(
      agents,
      /useJobs/,
      `${template} AGENTS.md should route durable side effects to app.useJobs`
    );
    assert.match(
      skill,
      /## Background jobs/i,
      `${template} SKILL.md should document the background-jobs pattern`
    );
    assert.match(
      skill,
      /at-least-once/i,
      `${template} SKILL.md should teach at-least-once delivery + idempotency`
    );

    // SKILL.md must declare scope, structure, and at least one workflow.
    assert.match(skill, /When to use this skill/i, `${template} SKILL.md should define boundaries`);
    assert.match(skill, /workflow/i, `${template} SKILL.md should describe workflows`);
    assert.match(skill, /Pitfalls|guardrails/i, `${template} SKILL.md should list guardrails`);
    // Description is the trigger: what + when + a negative, so the agent
    // can decide from frontmatter alone without loading the body.
    assert.match(
      skill,
      /Do not use for/i,
      `${template} SKILL.md description should include a negative trigger`
    );
    // The expanded best-practices skill must cover testing and security.
    assert.match(
      skill,
      /Testing best practices/i,
      `${template} SKILL.md should describe testing best practices`
    );
    assert.match(
      skill,
      /Security best practices/i,
      `${template} SKILL.md should describe security best practices`
    );
    // Rare topics stay in references/ (progressive disclosure). The body
    // must point at them with an explicit "read" so the agent does not
    // treat those files as scripts to run.
    assert.match(
      skill,
      /references\/mcp\.md/,
      `${template} SKILL.md should point at references/mcp.md`
    );
    assert.match(
      skill,
      /references\/ci-workflows\.md/,
      `${template} SKILL.md should point at references/ci-workflows.md`
    );
    assert.match(
      skill,
      /\*\*read\*\*\s+\[references\/migrating-from-express\.md\]/,
      `${template} SKILL.md should point at references/migrating-from-express.md with an explicit "read"`
    );
    await access(
      path.join(
        pkgRoot,
        "templates",
        template,
        "_agents/skills/daloyjs-best-practices/references/mcp.md"
      )
    );
    await access(
      path.join(
        pkgRoot,
        "templates",
        template,
        "_agents/skills/daloyjs-best-practices/references/ci-workflows.md"
      )
    );
    // The Express migration playbook is the body of the standalone
    // skills/express-to-daloyjs/SKILL.md at the repo root (installable with
    // `npx skills add daloyjs/daloy --skill express-to-daloyjs`). Keep the two
    // byte-identical so scaffolded projects and Express repos get one playbook.
    const migration = await readFile(
      path.join(
        pkgRoot,
        "templates",
        template,
        "_agents/skills/daloyjs-best-practices/references/migrating-from-express.md"
      ),
      "utf8"
    );
    const standalone = await readFile(
      path.join(pkgRoot, "..", "..", "skills", "express-to-daloyjs", "SKILL.md"),
      "utf8"
    );
    const standaloneBody = standalone.replace(/^---\n[\s\S]*?\n---\n\n/, "");
    assert.notEqual(standaloneBody, standalone, "standalone skill must carry frontmatter");
    assert.equal(
      migration,
      standaloneBody,
      `${template} references/migrating-from-express.md drifted from skills/express-to-daloyjs/SKILL.md`
    );
    // The playbook is the security tripwire for migrations: it must keep
    // forbidding the "make it work" weakenings.
    assert.match(migration, /Never strip these/);
    assert.match(migration, /secureDefaults: false/);
    assert.doesNotMatch(migration, /app\.use\(helmet\(\)\)/);
  }
});

test("scaffolded projects include AGENTS.md and SKILL.md at the conventional paths", async () => {
  // Verify the CLI actually copies the helper files out of the template
  // (i.e. they are not accidentally renamed or filtered by the copier).
  // SKILL.md lives under `.agents/skills/daloyjs-best-practices/` after the
  // copier renames `_agents/` → `.agents/`.
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"];
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    for (const template of templates) {
      const projectName = `agents-${template}`;
      const args = [
        path.join(pkgRoot, "bin/create-daloy.mjs"),
        projectName,
        "--template",
        template,
        "--no-install",
        "--no-git",
        "--yes",
      ];
      // Node-style templates also need an explicit package manager flag in
      // non-interactive mode; deno-basic ignores it.
      if (template !== "deno-basic") {
        args.push("--package-manager", "pnpm");
      }
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(process.execPath, args, {
          cwd: tmpDir,
          stdio: "ignore",
        });
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0, `scaffolding ${template} should succeed`);
      await access(path.join(tmpDir, projectName, "AGENTS.md"));
      await access(
        path.join(tmpDir, projectName, ".agents/skills/daloyjs-best-practices/SKILL.md")
      );
      await access(
        path.join(
          tmpDir,
          projectName,
          ".agents/skills/daloyjs-best-practices/references/mcp.md"
        )
      );
      await access(
        path.join(
          tmpDir,
          projectName,
          ".agents/skills/daloyjs-best-practices/references/ci-workflows.md"
        )
      );
      await access(
        path.join(
          tmpDir,
          projectName,
          ".agents/skills/daloyjs-best-practices/references/migrating-from-express.md"
        )
      );
      // The `_agents` placeholder must be renamed to `.agents` on copy.
      await assert.rejects(access(path.join(tmpDir, projectName, "_agents")));
      // SKILL.md must not also be left at the repo root.
      await assert.rejects(access(path.join(tmpDir, projectName, "SKILL.md")));
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("every template ships _vscode/mcp.json wiring the DaloyJS docs MCP server", async () => {
  // Authored as `_vscode/` so npm pack does not drop the dotfolder on
  // publish; the copier renames it to `.vscode/` on scaffold. The file gives
  // a freshly scaffolded project immediate access to the DaloyJS docs MCP
  // server from VS Code (and compatible editors) with no manual setup.
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"];
  for (const template of templates) {
    const raw = await readFile(
      path.join(pkgRoot, "templates", template, "_vscode", "mcp.json"),
      "utf8"
    );
    // Must be valid JSON declaring the daloyjs-docs HTTP server.
    const parsed = JSON.parse(raw);
    assert.ok(
      parsed.servers && typeof parsed.servers === "object",
      `${template} mcp.json must declare a "servers" object`
    );
    const server = parsed.servers["daloyjs-docs"];
    assert.ok(server, `${template} mcp.json must declare the "daloyjs-docs" server`);
    assert.equal(
      server.type,
      "http",
      `${template} daloyjs-docs server must use the http transport`
    );
    assert.equal(
      server.url,
      "https://daloyjs.dev/mcp",
      `${template} daloyjs-docs server must point at the DaloyJS docs MCP endpoint`
    );
  }
});

test("scaffolded projects include .vscode/mcp.json at the conventional path", async () => {
  // Verify the CLI copies the editor config out of the template and renames
  // `_vscode/` → `.vscode/` (i.e. it is not left as `_vscode` or filtered by
  // the copier).
  const templates = ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"];
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  try {
    for (const template of templates) {
      const projectName = `vscode-${template}`;
      const args = [
        path.join(pkgRoot, "bin/create-daloy.mjs"),
        projectName,
        "--template",
        template,
        "--no-install",
        "--no-git",
        "--yes",
      ];
      // Node-style templates also need an explicit package manager flag in
      // non-interactive mode; deno-basic ignores it.
      if (template !== "deno-basic") {
        args.push("--package-manager", "pnpm");
      }
      const exitCode = await new Promise((resolve) => {
        const proc = spawn(process.execPath, args, {
          cwd: tmpDir,
          stdio: "ignore",
        });
        proc.on("exit", (code) => resolve(code ?? 1));
        proc.on("error", () => resolve(1));
      });
      assert.equal(exitCode, 0, `scaffolding ${template} should succeed`);

      const mcpPath = path.join(tmpDir, projectName, ".vscode", "mcp.json");
      await access(mcpPath);
      const parsed = JSON.parse(await readFile(mcpPath, "utf8"));
      assert.equal(
        parsed.servers?.["daloyjs-docs"]?.url,
        "https://daloyjs.dev/mcp",
        `${template} scaffold must wire the daloyjs-docs MCP server`
      );

      // The `_vscode` placeholder must be renamed to `.vscode` on copy.
      await assert.rejects(access(path.join(tmpDir, projectName, "_vscode")));
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--yes + pnpm defaults install to N and skips dependency installation", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "pnpm-default-no-install";
  try {
    const { exitCode, stdout } = await new Promise((resolve) => {
      let buf = "";
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "pnpm",
          "--no-git",
          "--no-ci",
          "--yes",
          // intentionally omit --install / --no-install to exercise the default
        ],
        { cwd: tmpDir }
      );
      proc.stdout.on("data", (c) => (buf += c.toString()));
      proc.stderr.on("data", (c) => (buf += c.toString()));
      proc.on("exit", (code) => resolve({ exitCode: code ?? 1, stdout: buf }));
      proc.on("error", () => resolve({ exitCode: 1, stdout: buf }));
    });
    assert.equal(exitCode, 0);
    // Default-N for pnpm means node_modules must not exist.
    await assert.rejects(access(path.join(tmpDir, projectName, "node_modules")));
    // Post-install hint about the supply-chain embargo must surface.
    assert.match(stdout, /minimumReleaseAge: 1440/);
    assert.match(stdout, /ignore-scripts/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--yes + non-pnpm package manager defaults --with-ci to Y", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
  const projectName = "default-ci-on";
  try {
    const exitCode = await new Promise((resolve) => {
      const proc = spawn(
        process.execPath,
        [
          path.join(pkgRoot, "bin/create-daloy.mjs"),
          projectName,
          "--template",
          "node-basic",
          "--package-manager",
          "npm",
          "--no-install",
          "--no-git",
          "--yes",
          // intentionally omit --with-ci / --no-ci to exercise the default
        ],
        { cwd: tmpDir, stdio: "ignore" }
      );
      proc.on("exit", (code) => resolve(code ?? 1));
      proc.on("error", () => resolve(1));
    });
    assert.equal(exitCode, 0);
    // CI bundle must be scaffolded by default now.
    await access(path.join(tmpDir, projectName, ".github/workflows/ci.yml"));
    await access(path.join(tmpDir, projectName, ".github/workflows/deploy.yml"));
    await access(path.join(tmpDir, projectName, ".github/CODEOWNERS"));
    await access(path.join(tmpDir, projectName, "SECURITY.md"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("--help documents the secure-by-default install + CI defaults", async () => {
  const out = await new Promise((resolve) => {
    let buf = "";
    const proc = spawn(process.execPath, [path.join(pkgRoot, "bin/create-daloy.mjs"), "--help"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout.on("data", (c) => (buf += c.toString()));
    proc.stderr.on("data", (c) => (buf += c.toString()));
    proc.on("exit", () => resolve(buf));
    proc.on("error", () => resolve(buf));
  });
  assert.match(out, /minimumReleaseAge/);
  assert.match(out, /ignore-scripts/);
  assert.match(out, /--with-ci.*\(default: Y\)/);
  assert.match(out, /--with-deploy.*inherits --with-ci/);
});

// Drift guard: templates author dotfiles/dotdirs with an `_` prefix (e.g.
// `_gitignore`, `_agents`, `_npmrc`) so `npm pack` does not drop them, and the
// CLI's RENAME_ON_COPY map renames each back on copy. If someone adds a new
// `_`-prefixed template file but forgets the rename-map entry, the scaffold
// ships a literal `_foo` file. This test proves no `_`-prefixed entry ever
// survives into a scaffolded project, for every template.
async function collectUnderscorePrefixed(dir) {
  const offenders = [];
  async function walk(current, rel) {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const childRel = rel ? path.posix.join(rel, entry.name) : entry.name;
      if (entry.name.startsWith("_")) offenders.push(childRel);
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), childRel);
      }
    }
  }
  await walk(dir, "");
  return offenders;
}

for (const template of ["node-basic", "vercel", "cloudflare-worker", "bun-basic", "deno-basic"]) {
  test(`${template}: scaffold leaves no _-prefixed files (rename-map drift guard)`, async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-"));
    const projectName = "underscore-check";
    try {
      const { exitCode, output } = await runCreateDaloy(
        [projectName, "--template", template, "--no-install", "--no-git", "--yes"],
        { cwd: tmpDir }
      );
      assert.equal(exitCode, 0, `scaffold failed:\n${output}`);
      const offenders = await collectUnderscorePrefixed(path.join(tmpDir, projectName));
      assert.deepEqual(
        offenders,
        [],
        `scaffolded ${template} still contains _-prefixed entries (missing RENAME_ON_COPY entry?): ${offenders.join(", ")}`
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
}

/**
 * Recursively collect every file under `dir` whose path matches `predicate`.
 */
async function collectFiles(dir, predicate, acc = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      await collectFiles(full, predicate, acc);
    } else if (entry.isFile() && predicate(full)) {
      acc.push(full);
    }
  }
  return acc;
}

/**
 * Scaffold `template` with the CI bundle and hand the project dir to `assertions`.
 */
async function withCiScaffold(template, packageManager, assertions) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-ci-"));
  const projectName = "ci-scaffold";
  try {
    const args = [
      projectName,
      "--template",
      template,
      "--with-ci",
      "--code-owner",
      "@acme/security",
      "--no-install",
      "--no-git",
      "--yes",
    ];
    if (packageManager) args.splice(3, 0, "--package-manager", packageManager);
    const { exitCode, output } = await runCreateDaloy(args, { cwd: tmpDir });
    assert.equal(exitCode, 0, `scaffold failed for ${template}:\n${output}`);
    await assertions(path.join(tmpDir, projectName));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

const CI_SCAFFOLD_MATRIX = [
  ["node-basic", "pnpm"],
  ["bun-basic", "bun"],
  ["vercel", "npm"],
  ["cloudflare-worker", "yarn"],
  ["deno-basic", null],
];

for (const [template, packageManager] of CI_SCAFFOLD_MATRIX) {
  test(`${template}: generated workflows have no unrendered or comment-injected placeholders`, async () => {
    await withCiScaffold(template, packageManager, async (projectDir) => {
      const workflows = await collectFiles(
        path.join(projectDir, ".github"),
        (f) => f.endsWith(".yml") || f.endsWith(".yaml")
      );
      assert.ok(workflows.length > 0, "expected the CI bundle to produce workflow files");

      for (const file of workflows) {
        const src = await readFile(file, "utf8");
        const rel = path.relative(projectDir, file);

        const leftovers = src.match(/__[A-Z0-9_]+__/g);
        assert.equal(
          leftovers,
          null,
          `${rel} still contains unreplaced placeholders: ${[...new Set(leftovers ?? [])].join(", ")}`
        );

        // Regression guard: a template that names a multi-line placeholder
        // inside prose used to expand it into real YAML mid-comment, which
        // makes the whole workflow unparseable and GitHub silently refuses
        // to run it. A `#` line carrying a step key is that bug's signature.
        for (const [index, line] of src.split("\n").entries()) {
          if (!line.trimStart().startsWith("#")) continue;
          assert.doesNotMatch(
            line,
            /(- name:|^\s*#\s*run:)/,
            `${rel}:${index + 1} looks like YAML injected into a comment: ${line.trim()}`
          );
        }
      }
    });
  });
}

test("secret-scan keeps fetch-depth operands quoted so the history sweep is not shallow", async () => {
  // `0` is falsy in a GitHub Actions expression, so the unquoted form
  // `${{ ... && 0 || 1 }}` collapses to `1` and the daily full-history
  // gitleaks sweep silently degrades to a single-commit scan.
  for (const [template, packageManager] of [
    ["node-basic", "pnpm"],
    ["deno-basic", null],
  ]) {
    await withCiScaffold(template, packageManager, async (projectDir) => {
      const src = await readFile(
        path.join(projectDir, ".github/workflows/secret-scan.yml"),
        "utf8"
      );
      assert.match(
        src,
        /fetch-depth: \$\{\{ github\.event_name == 'schedule' && '0' \|\| '1' \}\}/
      );
      // Check the directive itself, not the comment above it — that comment
      // quotes the broken form on purpose to explain why the quoting matters.
      const fetchDepthLines = src
        .split("\n")
        .filter((line) => line.includes("fetch-depth:") && !line.trimStart().startsWith("#"));
      assert.equal(
        fetchDepthLines.length,
        1,
        `${template} has ${fetchDepthLines.length} fetch-depth directives`
      );
      assert.doesNotMatch(
        fetchDepthLines[0],
        /&& 0 \|\| 1/,
        `${template} reintroduced the falsy-zero fetch-depth`
      );
    });
  }
});

test("dast.yml boots each template with a command that template actually has", async () => {
  const expectations = [
    ["node-basic", "pnpm", ["pnpm build", "node dist/index.js"], []],
    ["bun-basic", "bun", ["bun src/index.ts"], ["pnpm install", "pnpm build"]],
    ["vercel", "npm", ["npm ci", "node src/dev.ts"], ["pnpm install", "pnpm build"]],
    [
      "cloudflare-worker",
      "yarn",
      ["yarn exec wrangler dev", "WRANGLER_SEND_METRICS"],
      ["pnpm install", "pnpm build"],
    ],
  ];

  for (const [template, packageManager, required, forbidden] of expectations) {
    await withCiScaffold(template, packageManager, async (projectDir) => {
      const src = await readFile(path.join(projectDir, ".github/workflows/dast.yml"), "utf8");
      for (const needle of required) {
        assert.ok(
          src.includes(needle),
          `${template} dast.yml is missing ${JSON.stringify(needle)}`
        );
      }
      for (const needle of forbidden) {
        assert.ok(
          !src.includes(needle),
          `${template} dast.yml still hard-codes ${JSON.stringify(needle)}`
        );
      }
      // Only node-basic defines a build script; the others must not try to run one.
      if (template !== "node-basic") {
        assert.ok(
          !/- name: Build\b/.test(src),
          `${template} has no build script but dast.yml runs one`
        );
      }
    });
  }
});

test("deno scaffolds get no DAST workflow (it is node-flavor only)", async () => {
  await withCiScaffold("deno-basic", null, async (projectDir) => {
    await assert.rejects(access(path.join(projectDir, ".github/workflows/dast.yml")));
  });
});

test("ci.yml enforces the contract gate every AGENTS.md calls mandatory", async () => {
  for (const [template, packageManager, expected] of [
    ["node-basic", "pnpm", "pnpm contract"],
    ["bun-basic", "bun", "bun run contract"],
    ["vercel", "npm", "npm run contract"],
    ["cloudflare-worker", "yarn", "yarn run contract"],
    ["deno-basic", null, "deno task contract"],
  ]) {
    await withCiScaffold(template, packageManager, async (projectDir) => {
      const src = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
      assert.match(src, /- name: Contract check/, `${template} ci.yml has no contract step`);
      assert.ok(
        src.includes(expected),
        `${template} ci.yml should run ${JSON.stringify(expected)}`
      );
    });
  }
});

test("node CI matrixes both ends of the engines.node range, except under Bun", async () => {
  await withCiScaffold("node-basic", "pnpm", async (projectDir) => {
    const src = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(src, /node-version: \[24, 26\]/);
    assert.match(src, /node-version: \$\{\{ matrix\.node-version \}\}/);
  });
  // bun-basic runs its tests under Bun, so a second Node job would only
  // burn CI minutes.
  await withCiScaffold("bun-basic", "bun", async (projectDir) => {
    const src = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.doesNotMatch(src, /matrix:/);
    assert.match(src, /node-version: 24/);
  });
});

test("deno CI gates on a frozen lockfile, the runtime's only integrity anchor", async () => {
  await withCiScaffold("deno-basic", null, async (projectDir) => {
    const src = await readFile(path.join(projectDir, ".github/workflows/ci.yml"), "utf8");
    assert.match(src, /deno install --frozen=true/);
  });
});

test("dependabot npm cooldown stays aligned with the .npmrc release-age policy", async () => {
  await withCiScaffold("node-basic", "pnpm", async (projectDir) => {
    const dependabot = await readFile(path.join(projectDir, ".github/dependabot.yml"), "utf8");
    assert.match(dependabot, /cooldown:\s*\n\s*default-days: 1/);
    const npmrc = await readFile(path.join(projectDir, ".npmrc"), "utf8");
    assert.match(
      npmrc,
      /minimum-release-age=1440/,
      "cooldown: 1 day and minimum-release-age=1440 are the same policy; keep them in sync"
    );
  });
});

test("Hey API snapshot pin and js-yaml override stay aligned with the repo root", async () => {
  const repoRoot = path.resolve(pkgRoot, "../..");
  const rootPkg = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
  const rootPin = rootPkg.devDependencies["@hey-api/openapi-ts"];
  // An exact pin: a range would let installs drift onto the stable 0.99.x
  // line, which crashes `gen:client` on TypeScript 7.
  assert.match(rootPin, /^0\.0\.0-next-\d{14}$/, "root must pin an exact Hey API snapshot");
  const rootWorkspace = await readFile(path.join(repoRoot, "pnpm-workspace.yaml"), "utf8");
  const rootYaml = /^  js-yaml: "([^"]+)"\r?$/m.exec(rootWorkspace)?.[1];
  assert.ok(rootYaml, "root pnpm-workspace.yaml must override js-yaml");
  for (const t of ["node-basic", "bun-basic"]) {
    const pkg = JSON.parse(await readFile(path.join(TEMPLATE_DIR(t), "package.json"), "utf8"));
    assert.equal(pkg.devDependencies["@hey-api/openapi-ts"], rootPin, `${t} Hey API pin drifted from root`);
    const workspace = await readFile(path.join(TEMPLATE_DIR(t), "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, /^overrides:\r?\n  js-yaml: "([^"]+)"\r?$/m, `${t} must ship the js-yaml override`);
    assert.equal(/^  js-yaml: "([^"]+)"\r?$/m.exec(workspace)?.[1], rootYaml, `${t} js-yaml override drifted from root`);
  }
  // Every docs page (all languages) that installs the generator must pin the
  // same snapshot: an unpinned install resolves to the stable 0.99.x line,
  // which crashes next to the latest `typescript` (7.x).
  const contentDir = path.join(repoRoot, "website/content");
  const pages = (await readdir(contentDir, { recursive: true })).filter((f) => f.endsWith(".mdx"));
  let pinnedPages = 0;
  for (const rel of pages) {
    const mdx = await readFile(path.join(contentDir, rel), "utf8");
    for (const match of mdx.matchAll(/@hey-api\/openapi-ts(@\S+)? prettier/g)) {
      assert.equal(match[1], `@${rootPin}`, `${rel} installs Hey API without the ${rootPin} pin`);
    }
    if (mdx.includes(`@hey-api/openapi-ts@${rootPin}`)) pinnedPages++;
  }
  assert.ok(pinnedPages >= 4, "expected the install, typed-client, getting-started, and bookstore pages to pin Hey API");
});

test("security overrides follow the scaffold into each package manager's own field", async () => {
  const pnpm = await scaffold("node-basic");
  const npm = await scaffold("node-basic", ["--package-manager", "npm"]);
  const yarn = await scaffold("node-basic", ["--package-manager", "yarn"]);
  const bun = await scaffold("bun-basic", ["--package-manager", "bun"]);
  const noBlock = await scaffold("cloudflare-worker", ["--package-manager", "npm"]);
  const readPkg = async (s) => JSON.parse(await readFile(path.join(s.dir, "package.json"), "utf8"));
  try {
    // pnpm keeps the block where pnpm reads it and adds nothing to package.json.
    const pnpmWorkspace = await readFile(path.join(pnpm.dir, "pnpm-workspace.yaml"), "utf8");
    assert.match(pnpmWorkspace, /^  js-yaml: "\^5\.4\.2"\r?$/m);
    assert.equal((await readPkg(pnpm)).overrides, undefined);
    // npm and bun read package.json `overrides`; yarn reads `resolutions`.
    for (const [s, field] of [
      [npm, "overrides"],
      [bun, "overrides"],
      [yarn, "resolutions"],
    ]) {
      await assert.rejects(access(path.join(s.dir, "pnpm-workspace.yaml")), "pnpm-only file must be removed");
      assert.deepEqual((await readPkg(s))[field], { "js-yaml": "^5.4.2" }, `${field} lost the js-yaml pin`);
    }
    assert.equal((await readPkg(yarn)).overrides, undefined, "yarn ignores `overrides`; don't write a dead field");
    // A template without an overrides block must not grow empty fields.
    const plain = await readPkg(noBlock);
    assert.equal(plain.overrides, undefined);
    assert.equal(plain.resolutions, undefined);
  } finally {
    for (const s of [pnpm, npm, yarn, bun, noBlock]) await rm(s.tmpDir, { recursive: true, force: true });
  }
});

test("scaffolded Dependabot never 'upgrades' the Hey API snapshot to the TS 6-only stable line", async () => {
  await withCiScaffold("node-basic", "pnpm", async (projectDir) => {
    const dependabot = await readFile(path.join(projectDir, ".github/dependabot.yml"), "utf8");
    assert.match(dependabot, /ignore:\s*\r?\n(?:\s*#.*\r?\n)*\s*- dependency-name: "@hey-api\/openapi-ts"/);
  });
});

test("TypeScript 6 switch instructions are rewritten for the chosen package manager", async () => {
  const cases = [
    ["node-basic", "pnpm", "pnpm add -D typescript@^6.0.3"],
    ["node-basic", "npm", "npm install -D typescript@^6.0.3"],
    ["node-basic", "yarn", "yarn add -D typescript@^6.0.3"],
    ["bun-basic", "bun", "bun add -d typescript@^6.0.3"],
    ["cloudflare-worker", "npm", "npm install -D typescript@^6.0.3"],
  ];
  for (const [template, pm, expected] of cases) {
    const s = await scaffold(template, ["--package-manager", pm]);
    try {
      const readme = await readFile(path.join(s.dir, "README.md"), "utf8");
      assert.ok(readme.includes(expected), `${template}/${pm} README should say: ${expected}`);
      if (pm !== "pnpm") assert.doesNotMatch(readme, /\bpnpm add -D\b/, `${template}/${pm} kept a pnpm-only command`);
    } finally {
      await rm(s.tmpDir, { recursive: true, force: true });
    }
  }
});

test("scorecard does not hard-code publish_results, which fails on private repos", async () => {
  await withCiScaffold("node-basic", "pnpm", async (projectDir) => {
    const src = await readFile(path.join(projectDir, ".github/workflows/scorecard.yml"), "utf8");
    assert.doesNotMatch(src, /publish_results: true/);
    assert.match(src, /publish_results: \$\{\{ vars\.SCORECARD_PUBLISH_RESULTS == 'true' \}\}/);
  });
});

test("every scheduled security workflow declares a concurrency group", async () => {
  await withCiScaffold("node-basic", "pnpm", async (projectDir) => {
    const workflows = await collectFiles(path.join(projectDir, ".github/workflows"), (f) =>
      f.endsWith(".yml")
    );
    for (const file of workflows) {
      const src = await readFile(file, "utf8");
      assert.match(
        src,
        /^concurrency:$/m,
        `${path.basename(file)} has no concurrency group, so push + PR double-run it`
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Regression guards from the 2026-09-28 template review. Each one pins a bug
// that shipped: a stale Deno lock, a Bun typecheck that failed on a fresh
// scaffold, an unquoted test glob that silently dropped the contract gate,
// .npmrc hardening pnpm 11 ignores, a Vercel deploy that could not build, and
// a Bun scaffold with no install cooldown.
// ---------------------------------------------------------------------------

const TEMPLATE_DIR = (t) => path.join(pkgRoot, "templates", t);

async function scaffold(template, extraArgs = []) {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-review-"));
  const { exitCode, output } = await runCreateDaloy(
    ["app", "--template", template, "--no-install", "--no-git", "--yes", ...extraArgs],
    { cwd: tmpDir }
  );
  assert.equal(exitCode, 0, output);
  return { tmpDir, dir: path.join(tmpDir, "app") };
}

test("deno-basic deno.lock pins the same @daloyjs/core version deno.json requires", async () => {
  const denoJson = JSON.parse(await readFile(path.join(TEMPLATE_DIR("deno-basic"), "deno.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(TEMPLATE_DIR("deno-basic"), "deno.lock"), "utf8"));
  const spec = denoJson.imports["@daloyjs/core"];
  const pinned = /^npm:@daloyjs\/core@\^(.+)$/.exec(spec ?? "")?.[1];
  assert.ok(pinned && (await denoTemplateAllowedVersions()).includes(pinned), `unexpected pin ${spec}`);
  // `deno install --frozen=true` (generated CI) fails unless the lock carries
  // exactly this specifier. Refresh deno.lock whenever deno.json is bumped.
  assert.equal(lock.specifiers[spec], pinned, "deno.lock is stale: refresh it with the deno.json bump");
  assert.ok(`@daloyjs/core@${pinned}` in lock.npm, "deno.lock is missing the locked core package");
  assert.ok(
    !Object.keys(lock.jsr ?? {}).some((k) => k.startsWith("@daloyjs/")),
    "deno.lock must not also lock a JSR copy of core"
  );
});

test("deno-basic Docker build and deploy verify both enforce the frozen lockfile", async () => {
  const dockerfile = await readFile(path.join(TEMPLATE_DIR("deno-basic"), "_Dockerfile"), "utf8");
  assert.match(dockerfile, /^RUN deno install --frozen=true --entrypoint src\/main\.ts$/m);
  assert.doesNotMatch(dockerfile, /\|\|\s*deno cache/, "no unlocked fallback");
  const deploy = await readFile(path.join(pkgRoot, "templates/_ci/deno/_github/workflows/deploy.yml"), "utf8");
  assert.match(deploy, /run: deno install --frozen=true/);
  assert.match(deploy, /run: deno task contract/);
  const denoJson = JSON.parse(await readFile(path.join(TEMPLATE_DIR("deno-basic"), "deno.json"), "utf8"));
  assert.equal(denoJson.tasks.typecheck, "deno check src/ tests/ scripts/");
  for (const task of ["dev", "start"]) {
    assert.doesNotMatch(denoJson.tasks[task], /--allow-read|--allow-env(?!=)/, `${task} keeps env scoped`);
  }
});

test("bun-basic typechecks under pnpm: tsconfig types names the @types/bun package", async () => {
  const tsconfig = JSON.parse(await readFile(path.join(TEMPLATE_DIR("bun-basic"), "tsconfig.json"), "utf8"));
  // "bun-types" is a transitive dependency pnpm does not hoist, so tsc cannot
  // resolve it and `pnpm typecheck` fails on every fresh scaffold.
  assert.deepEqual(tsconfig.compilerOptions.types, ["bun"]);
  const pkg = JSON.parse(await readFile(path.join(TEMPLATE_DIR("bun-basic"), "package.json"), "utf8"));
  assert.equal(pkg.engines.bun, ">=1.3.0", "bunfig minimumReleaseAge needs Bun >= 1.3");
});

test("node --test globs are quoted so sh cannot drop root-level tests", async () => {
  for (const t of ["node-basic", "vercel", "cloudflare-worker"]) {
    const pkg = JSON.parse(await readFile(path.join(TEMPLATE_DIR(t), "package.json"), "utf8"));
    assert.equal(pkg.scripts.test, 'node --test "tests/**/*.test.ts"', t);
  }
});

test("pnpm hardening lives in pnpm-workspace.yaml, where pnpm 11 reads it", async () => {
  for (const t of ["node-basic", "bun-basic", "vercel", "cloudflare-worker"]) {
    const yaml = await readFile(path.join(TEMPLATE_DIR(t), "pnpm-workspace.yaml"), "utf8");
    for (const key of [
      "minimumReleaseAge: 1440",
      "ignoreScripts: true",
      "strictPeerDependencies: true",
      "verifyStoreIntegrity: true",
      "blockExoticSubdeps: true",
    ]) {
      assert.match(yaml, new RegExp(`^${key}$`, "m"), `${t} ${key}`);
    }
  }
});

test("--package-manager bun writes bunfig.toml with the 24h release-age cooldown", async () => {
  const { tmpDir, dir } = await scaffold("node-basic", ["--package-manager", "bun"]);
  try {
    const bunfig = await readFile(path.join(dir, "bunfig.toml"), "utf8");
    assert.match(bunfig, /^\[install\]$/m);
    assert.match(bunfig, /^minimumReleaseAge = 86400$/m);
    const readme = await readFile(path.join(dir, "README.md"), "utf8");
    assert.match(readme, /`bunfig\.toml`\), a supply-chain safeguard/);
    assert.doesNotMatch(readme, /pnpm-workspace\.yaml/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("bun-basic docs use the default package manager, rewritten per scaffold", async () => {
  const pnpmScaffold = await scaffold("bun-basic");
  const bunScaffold = await scaffold("bun-basic", ["--package-manager", "bun"]);
  try {
    const pnpmReadme = await readFile(path.join(pnpmScaffold.dir, "README.md"), "utf8");
    assert.match(pnpmReadme, /^pnpm install$/m);
    assert.doesNotMatch(pnpmReadme, /^bun install$/m, "a pnpm scaffold must not tell users to bun install");
    const pnpmAgents = await readFile(path.join(pnpmScaffold.dir, "AGENTS.md"), "utf8");
    assert.match(pnpmAgents, /Package manager: pnpm\./);
    const bunAgents = await readFile(path.join(bunScaffold.dir, "AGENTS.md"), "utf8");
    assert.match(bunAgents, /Package manager: bun\./);
    const ci = await readFile(path.join(pnpmScaffold.dir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, /single `Verify` check/);
    assert.doesNotMatch(ci, /Verify \(24\)/);
  } finally {
    await rm(pnpmScaffold.tmpDir, { recursive: true, force: true });
    await rm(bunScaffold.tmpDir, { recursive: true, force: true });
  }
});

test("vercel pnpm scaffolds pin packageManager (Vercel build) and ship .vercelignore", async () => {
  const bin = await readFile(path.join(pkgRoot, "bin/create-daloy.mjs"), "utf8");
  const pinned = /const PINNED_PNPM_VERSION = "([^"]+)"/.exec(bin)?.[1];
  assert.ok(pinned, "PINNED_PNPM_VERSION constant");
  const vercel = await scaffold("vercel");
  const node = await scaffold("node-basic");
  const vercelNpm = await scaffold("vercel", ["--package-manager", "npm"]);
  try {
    const pkg = JSON.parse(await readFile(path.join(vercel.dir, "package.json"), "utf8"));
    assert.equal(pkg.packageManager, `pnpm@${pinned}`);
    // TypeScript 7 drops the JS API @vercel/node loads; see the template README.
    assert.match(pkg.devDependencies.typescript, /^\^5\./);
    const nodePkg = JSON.parse(await readFile(path.join(node.dir, "package.json"), "utf8"));
    assert.equal(nodePkg.packageManager, undefined, "only the Vercel template needs the pin");
    const npmPkg = JSON.parse(await readFile(path.join(vercelNpm.dir, "package.json"), "utf8"));
    assert.equal(npmPkg.packageManager, undefined, "never pin pnpm in an npm scaffold");
    const ignore = await readFile(path.join(vercel.dir, ".vercelignore"), "utf8");
    assert.match(ignore, /^\.env$/m);
    const dockerfile = await readFile(path.join(vercel.dir, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^CMD \["node", "src\/dev\.ts"\]$/m, "vercel dev needs a login; not runnable in a container");
    const ci = await readFile(path.join(vercel.dir, ".github/workflows/ci.yml"), "utf8");
    assert.match(ci, new RegExp(`version: ${pinned.replaceAll(".", "\\.")}`));
  } finally {
    for (const s of [vercel, node, vercelNpm]) await rm(s.tmpDir, { recursive: true, force: true });
  }
});

test("Dockerfiles pin pnpm to the CI version and npm scaffolds still rewrite the install", async () => {
  const bin = await readFile(path.join(pkgRoot, "bin/create-daloy.mjs"), "utf8");
  const pinned = /const PINNED_PNPM_VERSION = "([^"]+)"/.exec(bin)?.[1];
  for (const t of ["node-basic", "bun-basic", "vercel", "cloudflare-worker"]) {
    const dockerfile = await readFile(path.join(TEMPLATE_DIR(t), "_Dockerfile"), "utf8");
    assert.match(dockerfile, new RegExp(`corepack prepare pnpm@${pinned.replaceAll(".", "\\.")} --activate`), t);
    assert.doesNotMatch(dockerfile, /pnpm@latest/, t);
  }
  const npm = await scaffold("node-basic", ["--package-manager", "npm"]);
  try {
    const dockerfile = await readFile(path.join(npm.dir, "Dockerfile"), "utf8");
    assert.match(dockerfile, /RUN npm ci --ignore-scripts/);
    assert.doesNotMatch(dockerfile, /corepack prepare pnpm/);
  } finally {
    await rm(npm.tmpDir, { recursive: true, force: true });
  }
});

test("secret files stay out of git, images, and uploads", async () => {
  for (const t of ["node-basic", "bun-basic", "vercel", "cloudflare-worker", "deno-basic"]) {
    const gitignore = await readFile(path.join(TEMPLATE_DIR(t), "_gitignore"), "utf8");
    const dockerignore = await readFile(path.join(TEMPLATE_DIR(t), "_dockerignore"), "utf8");
    for (const [name, file] of [["_gitignore", gitignore], ["_dockerignore", dockerignore]]) {
      assert.match(file, /^\*\.pem$/m, `${t} ${name} *.pem`);
      assert.match(file, /^\*\.key$/m, `${t} ${name} *.key`);
    }
  }
  const cf = await readFile(path.join(TEMPLATE_DIR("cloudflare-worker"), "_dockerignore"), "utf8");
  assert.match(cf, /^\.dev\.vars$/m, "wrangler local secrets must not be baked into the image");
});

test("container-scan resolves ARG-driven FROM lines instead of skipping them", async () => {
  for (const bundle of ["node", "deno"]) {
    const yml = await readFile(path.join(pkgRoot, `templates/_ci/${bundle}/_github/workflows/container-scan.yml`), "utf8");
    assert.match(yml, /def="\$\(grep -E "\^ARG \$\{name\}=" Dockerfile/, bundle);
  }
});

test("agent skills only reference APIs that exist", async () => {
  for (const t of ["node-basic", "bun-basic", "vercel", "cloudflare-worker", "deno-basic"]) {
    const skill = await readFile(path.join(TEMPLATE_DIR(t), "_agents/skills/daloyjs-best-practices/SKILL.md"), "utf8");
    assert.doesNotMatch(skill, /`ctx\.log[.`]/, `${t}: the logger is ctx.state.log`);
    assert.doesNotMatch(skill, /ctx\.requestId/, `${t}: the request id is ctx.state.requestId`);
    assert.doesNotMatch(skill, /`tracing\(\)`/, `${t}: the export is otelTracing(opts)`);
  }
  const cf = await readFile(path.join(TEMPLATE_DIR("cloudflare-worker"), "_agents/skills/daloyjs-best-practices/SKILL.md"), "utf8");
  assert.doesNotMatch(cf, /buildApp\(env\)/, "never build the App per request (resets the rateLimit store)");
  assert.doesNotMatch(cf, /export default \{\s*fetch:/, "export toFetchHandler(app) directly");
});

test("[unhappy] bun scaffolds declare an empty trustedDependencies so no install script runs", async () => {
  for (const template of ["node-basic", "bun-basic", "cloudflare-worker", "vercel"]) {
    const { tmpDir, dir } = await scaffold(template, ["--package-manager", "bun"]);
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
      assert.deepEqual(pkg.trustedDependencies, [], `${template}: Bun must not run default-trusted lifecycle scripts`);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }
});

test("[happy] non-bun scaffolds do not gain a trustedDependencies field", async () => {
  const { tmpDir, dir } = await scaffold("node-basic");
  try {
    const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
    assert.equal(pkg.trustedDependencies, undefined);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("deno-basic ships a 24h dependency cooldown", async () => {
  const deno = JSON.parse(await readFile(path.join(TEMPLATE_DIR("deno-basic"), "deno.json"), "utf8"));
  assert.equal(deno.minimumDependencyAge, "P1D");
});

test("[unhappy] --force does not write through a symlink in the target directory", async () => {
  const { symlink, lstat } = await import("node:fs/promises");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-symlink-"));
  try {
    const victim = path.join(tmpDir, "victim.txt");
    await writeFile(victim, "ORIGINAL");
    const dir = path.join(tmpDir, "proj");
    await mkdir(dir);
    await symlink(victim, path.join(dir, "AGENTS.md"));
    const result = await runCreateDaloy(
      ["proj", "--force", "--no-install", "--no-git", "--no-ci", "--yes"],
      { cwd: tmpDir },
    );
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(await readFile(victim, "utf8"), "ORIGINAL", "file outside the project must be untouched");
    assert.equal((await lstat(path.join(dir, "AGENTS.md"))).isSymbolicLink(), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

/** Run the CLI with a stub `yarn` on PATH that reports the given version. */
async function scaffoldWithYarn(version) {
  const { chmod } = await import("node:fs/promises");
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "create-daloy-yarn-"));
  const bin = path.join(tmpDir, "bin");
  await mkdir(bin);
  const marker = path.join(tmpDir, "yarn-install-ran");
  const stub = path.join(bin, "yarn");
  await writeFile(
    stub,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi\nif [ "$1" = "install" ]; then echo ran > "${marker}"; fi\nexit 0\n`,
  );
  await chmod(stub, 0o755);
  const output = await new Promise((resolve) => {
    let out = "";
    const proc = spawn(
      process.execPath,
      [path.join(pkgRoot, "bin/create-daloy.mjs"), "app", "--pm", "yarn", "--install", "--no-git", "--yes"],
      { cwd: tmpDir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } },
    );
    proc.stdout.on("data", (chunk) => (out += chunk.toString()));
    proc.stderr.on("data", (chunk) => (out += chunk.toString()));
    proc.on("exit", () => resolve(out));
  });
  const installed = await access(marker).then(() => true, () => false);
  await rm(tmpDir, { recursive: true, force: true });
  return { output, installed };
}

test("[unhappy] Yarn 1 gets a no-cooldown warning and no automatic install", { skip: process.platform === "win32" }, async () => {
  const { output, installed } = await scaffoldWithYarn("1.22.22");
  assert.match(output, /Yarn 1\.x, which has no release-age cooldown/);
  assert.match(output, /Skipping the automatic install/);
  assert.equal(installed, false, "yarn install must not run on a Yarn without a cooldown");
});

test("[happy] Yarn 4 installs without the warning", { skip: process.platform === "win32" }, async () => {
  const { output, installed } = await scaffoldWithYarn("4.18.1");
  assert.doesNotMatch(output, /no release-age cooldown/);
  assert.equal(installed, true);
});

test("every bun scaffold declares the Bun floor its cooldown needs", async () => {
  for (const template of ["node-basic", "bun-basic", "cloudflare-worker", "vercel"]) {
    const { tmpDir, dir } = await scaffold(template, ["--package-manager", "bun"]);
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
      assert.equal(pkg.engines.bun, ">=1.3.0", `${template}: bunfig minimumReleaseAge needs Bun >= 1.3`);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }
});

test("vercel template keeps a public/ directory so the project root is not served statically", async () => {
  const { tmpDir, dir } = await scaffold("vercel");
  try {
    const robots = await readFile(path.join(dir, "public", "robots.txt"), "utf8");
    assert.match(robots, /Disallow: \//);
    const ignore = await readFile(path.join(dir, ".vercelignore"), "utf8");
    assert.match(ignore, /^\*\.p12$/m);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
