/**
 * Deno adapter — `Deno.serve` is web-standard fetch.
 *
 * Supports the modern `Deno.serve(options, handler)` signature: HTTPS via
 * `cert`/`key`, an `onListen` callback, an `onError` hook, and signal-based
 * graceful shutdown (also wired to SIGTERM/SIGINT when `handleSignals` is
 * left at the default).
 */
import type { App } from "../app.js";
import { setConnInfo } from "../conn-info.js";
import { badRequestTargetResponse, canonicalWebRequest } from "../internal-request-target.js";

/** Options forwarded to `Deno.serve` by {@link serve}. */
export interface DenoServeOptions {
  /** TCP port to listen on. Defaults to `3000`. */
  port?: number;
  /** Interface to bind. Defaults to `"0.0.0.0"`. */
  hostname?: string;
  /** Optional external signal that triggers graceful shutdown. */
  signal?: AbortSignal;
  /** Optional TLS certificate (PEM). When supplied together with `key`, serves HTTPS. */
  cert?: string;
  /** Optional TLS private key (PEM). Pairs with `cert`. */
  key?: string;
  /** Invoked once the server is listening. */
  onListen?: (info: { hostname: string; port: number }) => void;
  /** Invoked when the fetch handler itself throws. Must return a fallback Response. */
  onError?: (err: unknown) => Response | Promise<Response>;
  /** Listen for SIGTERM/SIGINT and shut down. Default: true. */
  handleSignals?: boolean;
  /**
   * Budget for the whole graceful shutdown, in milliseconds: in-flight
   * requests get this long, then the server is aborted so `shutdown()`
   * settles even if a client is still holding a connection. Default: 10000.
   */
  shutdownTimeoutMs?: number;
}

/** Handle returned by {@link serve}; call `shutdown()` to drain. */
export interface DenoServerHandle {
  /** Graceful shutdown: drains {@link App.shutdown} hooks, then stops the Deno server. Idempotent. */
  shutdown: () => Promise<void>;
}

/**
 * Start `Deno.serve` bound to the given {@link App} with graceful-shutdown wiring.
 *
 * @param app - The DaloyJS {@link App} whose `fetch` serves each request.
 * @param opts - Listener/TLS/shutdown options; see {@link DenoServeOptions}.
 * @returns A {@link DenoServerHandle} whose `shutdown()` drains in-flight requests.
 * @throws Error when the Deno runtime (`globalThis.Deno.serve`) is not detected.
 * @throws Error in production when `app.assertSecureConfig()` finds a boot-guard
 *   violation, so an insecure route table fails at startup, not on the first request.
 */
export function serve(app: App, opts: DenoServeOptions = {}): DenoServerHandle {
  // Refuse an insecure configuration now, before listening, instead of on the
  // first request; then install the development-only Host allowlist.
  app.assertSecureConfig();
  (app as unknown as Record<symbol, (() => void) | undefined>)[
    Symbol.for("daloyjs.app.listenerDevHosts")
  ]?.();
  const D = (
    globalThis as {
      Deno?: {
        serve?: unknown;
        addSignalListener?: (sig: string, fn: () => void) => void;
        removeSignalListener?: (sig: string, fn: () => void) => void;
        exit?: (code?: number) => never;
      };
    }
  ).Deno;
  const denoServe = D?.serve as
    | ((
        init: Record<string, unknown>,
        handler: (
          req: Request,
          info?: { remoteAddr?: { hostname?: string; port?: number } }
        ) => Response | Promise<Response>
      ) => { shutdown?: () => Promise<void> })
    | undefined;
  if (!denoServe) throw new Error("Deno runtime not detected");

  const controller = new AbortController();
  const init: Record<string, unknown> = {
    port: opts.port ?? 3000,
    hostname: opts.hostname ?? "0.0.0.0",
    signal: controller.signal,
  };
  if (opts.cert && opts.key) {
    init.cert = opts.cert;
    init.key = opts.key;
  }
  if (opts.onListen) init.onListen = opts.onListen;
  if (opts.onError) init.onError = opts.onError;

  const servesTls = Boolean(opts.cert && opts.key);
  const server = denoServe(init, (raw, info) => {
    // `Deno.serve` builds `request.url` from the raw Host header and
    // request-target without WHATWG parsing. Refuse an unsafe authority and
    // canonicalize a path that parsing would rewrite, so the router and
    // `new URL()` consumers (`except()`, tenancy, allowedHosts) cannot disagree.
    const req = canonicalWebRequest(raw);
    if (req === undefined) return badRequestTargetResponse();
    // Fulfil the conn-info contract with the immediate TCP peer from
    // `Deno.serve`'s handler info, so `getConnInfo` / `resolveClientIp` /
    // `behindProxy` work on Deno. Never derived from spoofable headers.
    const addr = info?.remoteAddr;
    if (addr?.hostname !== undefined) {
      setConnInfo(req, {
        remoteAddress: addr.hostname,
        remotePort: addr.port,
        tls: servesTls,
      });
    }
    return app.fetch(req);
  });

  const onAbort = () => {
    void shutdown();
  };
  // On a signal, exit once shutdown has settled, as the Node and Bun adapters
  // do: a connection a client is still holding would otherwise keep the
  // process alive until the platform kills it.
  const onSignal = () => {
    void shutdown().then(() => D?.exit?.(0));
  };
  if (opts.handleSignals !== false && typeof D?.addSignalListener === "function") {
    D.addSignalListener("SIGTERM", onSignal);
    D.addSignalListener("SIGINT", onSignal);
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  let stopped = false;
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    opts.signal?.removeEventListener("abort", onAbort);
    if (opts.handleSignals !== false && typeof D?.removeSignalListener === "function") {
      D.removeSignalListener("SIGTERM", onSignal);
      D.removeSignalListener("SIGINT", onSignal);
    }
    // Drain app-level hooks first (while the HTTP server can still respond),
    // then ask Deno to stop gracefully — `server.shutdown()` stops accepting
    // new connections and lets in-flight requests finish. Abort only as a
    // fallback for runtimes that lack `HttpServer.shutdown()`: Deno 2.9 closes
    // the listener resource inside shutdown(), so aborting the same signal
    // afterwards throws BadResource.
    const budgetMs = opts.shutdownTimeoutMs ?? 10_000;
    const deadline = Date.now() + budgetMs;
    await app.shutdown(budgetMs);
    if (!server.shutdown) {
      controller.abort();
      return;
    }
    // `server.shutdown()` waits for every open connection, including one whose
    // client was answered early and never finished its upload. Wait for what
    // is left of the budget and no longer, so shutdown always settles. (The
    // listener is already closed by then; aborting it as well throws
    // BadResource on Deno 2.9, so the stragglers are left to the exit below.)
    let force: ReturnType<typeof setTimeout> | undefined;
    const graceful = server.shutdown().then(
      () => undefined,
      () => undefined
    );
    const timedOut = new Promise<void>((resolve) => {
      force = setTimeout(resolve, Math.max(0, deadline - Date.now()));
    });
    await Promise.race([graceful, timedOut]);
    clearTimeout(force);
  };

  return { shutdown };
}
