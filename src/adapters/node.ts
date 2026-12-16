/**
 * Node adapter: translates IncomingMessage/ServerResponse to web-standard
 * Request/Response. Includes graceful shutdown wired to SIGTERM/SIGINT.
 */

import { isPlainAuthority, pathNeedsCanonicalization } from "../internal-request-target.js";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import type { App } from "../app.js";
import {
  DALOY_RAW_BODY,
  DALOY_RAW_STREAM,
  DALOY_REQUEST_RAW_BODY,
  DALOY_LIGHT_RESPONSE_OK,
  DALOY_REQUEST_ABORT,
  DALOY_REQUEST_BODY_SOLICIT,
} from "../app.js";
import { BadRequestError } from "../errors.js";
import {
  setClientCertificate,
  normalizePeerCertificate,
  type PeerCertificateLike,
} from "../mtls.js";
import { setConnInfo } from "../conn-info.js";
import {
  FrameSink,
  buildWebSocketHeaders,
  buildWebSocketQuery,
  encodeFrame,
  encodeClosePayload,
  encodeSendPayload,
  validateUpgrade,
  validateSelectedSubprotocol,
  checkWebSocketOrigin,
  WS_OPCODE,
  WS_CLOSE_CODE,
  WebSocketMessageGate,
  WS_READY_STATE,
  WS_MAX_CONTROL_PAYLOAD,
  WebSocketProtocolError,
  WebSocketPayloadTooLargeError,
  isRefusedUpgradeDecision,
  REFUSED_UPGRADE_DECISION_MESSAGE,
  type NormalizedWebSocketOptions,
  type WebSocketConnection,
  type WebSocketContext,
  type WebSocketHandler,
} from "../websocket.js";

/** Options for the Node.js {@link serve} entry point. */
export interface NodeServerOptions {
  /** TCP port to listen on. Defaults to `3000`. */
  port?: number;
  /** Interface to bind. Defaults to `"0.0.0.0"`. */
  hostname?: string;
  /**
   * Connection-level timeout in ms, applied to BOTH `headersTimeout` and
   * `requestTimeout`. A client that has not finished sending its request
   * headers (or whole request) within this window is hung up on with `408`.
   * This is the slowloris / slow-header defense: the adapter also lowers
   * Node's `connectionsCheckingInterval` to a fraction of this value so the
   * timeout is actually *enforced* near when it elapses, rather than only at
   * Node's default 30s sweep (which would let a stalled or byte-trickling
   * connection hold a socket open far past the configured timeout). Set `0`
   * to disable timeouts entirely. Default: 30000.
   */
  connectionTimeoutMs?: number;
  /**
   * Budget for the whole graceful shutdown, in milliseconds. In-flight
   * requests get this long to finish; connections that are owed nothing (idle,
   * or a request head that never finished arriving) are closed at once, and
   * whatever is still open when the budget runs out is closed too, so
   * `close()` settles and the process exits within about this long. Keep it
   * below the platform's kill timeout (Docker's default is 10 seconds).
   * Default: 10000.
   */
  shutdownTimeoutMs?: number;
  /** Listen for SIGTERM/SIGINT and shut down. Default: true. */
  handleSignals?: boolean;
  /** Maximum HTTP header size bytes (DoS protection). Default: 16 KiB. */
  maxHeaderBytes?: number;
  /**
   * Maximum number of incoming HTTP header fields, forwarded to Node's
   * `server.maxHeadersCount`. This is the native, parser-level counterpart to
   * the framework's portable {@link "../app.js".AppOptions.maxHeaderCount}
   * guard: a header-count flood is dropped by the HTTP parser before it ever
   * becomes a `Request`, which is the cheapest place to shed header-count
   * amplification (the dimension abused by the "HTTP/2 Bomb"). Node's own
   * default is `2000`; this adapter tightens it to `100` to mirror the
   * application-tier cap. Set `0` to disable (use Node's unbounded default).
   *
   * Note: Node's parser (llhttp) *silently truncates* headers past this cap
   * rather than rejecting the request, so the adapter additionally refuses
   * any request *or WebSocket upgrade* whose raw field count reaches the cap
   * with `431` — at the cap, a truncated flood is indistinguishable from a
   * legitimate handshake. Default: 100.
   *
   * @since 0.38.0
   */
  maxHeaderCount?: number;
  /**
   * Maximum number of concurrent sockets the server will accept, forwarded to
   * Node's `server.maxConnections`. Acts as connection-layer admission
   * control: once the limit is reached, additional incoming connections are
   * rejected at accept time instead of being queued into the event loop,
   * where they would otherwise inflate tail latency for everyone under
   * overload. Pair it with an upstream load balancer / API gateway that
   * translates the rejection into a `503 Retry-After` for clients. Leave
   * unset for Node's default (unbounded). Default: unset.
   */
  maxConnections?: number;
  /**
   * Length of the kernel queue of connections that have completed the TCP
   * handshake and are waiting for the server to accept them, forwarded to
   * `server.listen()`. Node's default is 511; the operating system caps the
   * value (`net.core.somaxconn` on Linux). When more connections arrive at
   * once than the queue holds, the extra ones are dropped or reset before the
   * server sees them, so raise it for services that take reconnect storms
   * (thousands of clients or load-balancer connections opening together).
   * Must be a positive integer. Default: Node's (511).
   */
  backlog?: number;
  /**
   * When true, honor `x-forwarded-proto` and `x-forwarded-host` headers when
   * constructing the request URL. Enable this only when running behind a
   * trusted reverse proxy (e.g. a TLS-terminating load balancer); otherwise
   * clients can spoof the scheme/host. Default: false.
   */
  trustProxy?: boolean;
  /**
   * Maximum declared `Content-Length` (in bytes) for which the Node adapter
   * pre-buffers the request body into a `Uint8Array` before constructing the
   * `Request`. Bodies above this threshold fall back to the streaming
   * `Readable.toWeb(req)` path so the adapter never holds an unbounded buffer
   * per in-flight request — important under high concurrency where N
   * simultaneous large uploads would otherwise pin N × threshold bytes of
   * memory. The threshold is independently capped by `App.bodyLimitBytes`,
   * which is the actual security limit. Default: 256 KiB.
   */
  bufferedBodyMaxBytes?: number;
  /**
   * Total declared bytes the adapter may hold in pre-buffered request bodies
   * at one time, across all connections. Pre-buffering happens before route
   * matching and before any `preBody` hook, so without a ceiling N
   * unauthenticated connections can each park up to
   * {@link NodeServerOptions.bufferedBodyMaxBytes} in memory at once. A request
   * that would exceed the budget skips the fast path: it is dispatched at once
   * on the streaming path, and its body is not read from the socket until the
   * app asks for it, so authentication answers first. Nothing is refused; the
   * request is only slower. `0` sends every body down that path.
   * Must be a finite non-negative number. Default: 32 MiB.
   */
  bufferedBodyBudgetBytes?: number;
}

/** Handle returned by {@link serve} exposing the underlying Node `Server` plus a `close()` for graceful shutdown. */
export interface NodeServerHandle {
  /** The underlying `node:http` `Server` instance, for advanced wiring (extra listeners, address introspection). */
  server: Server;
  /**
   * Bound TCP port once the server emits `listening`.
   *
   * Before the listener is ready, this is the requested
   * {@link NodeServerOptions.port} (default `3000`). In particular, callers
   * using `port: 0` must await the server's `listening` event before reading
   * this property to receive the OS-assigned ephemeral port.
   */
  port: number;
  /** Graceful shutdown: drains {@link App.shutdown} hooks, destroys WebSocket sockets, then closes the server. Idempotent. */
  close(): Promise<void>;
}

/**
 * Start a Node.js HTTP (and optional WebSocket) server bound to the given {@link App}.
 *
 * @param app - The DaloyJS {@link App} whose `fetch` (and WebSocket routes) serve requests.
 * @param opts - Listener, timeout, proxy-trust, and hardening options; see {@link NodeServerOptions}.
 * @returns A {@link NodeServerHandle} exposing the Node `Server`, the `port`, and a graceful `close()`.
 * @throws Error in production when `app.assertSecureConfig()` finds a boot-guard
 *   violation, so an insecure route table fails at startup, not on the first request.
 */
export function serve(app: App, opts: NodeServerOptions = {}): NodeServerHandle {
  // Refuse an insecure configuration now, before listening, instead of on the
  // first request; then install the development-only Host allowlist.
  app.assertSecureConfig();
  (app as unknown as Record<symbol, (() => void) | undefined>)[
    Symbol.for("daloyjs.app.listenerDevHosts")
  ]?.();
  const trustProxy = opts.trustProxy === true;
  const appBehindProxy = (app as unknown as { options?: { behindProxy?: unknown } }).options?.behindProxy;
  if (trustProxy && appBehindProxy === "none") {
    throw new Error(
      'serve(): trustProxy: true contradicts app({ behindProxy: "none" }). With it, any client ' +
        "could set X-Forwarded-Host / X-Forwarded-Proto and change the URL your app sees (and the " +
        "links it generates, e.g. password resets). Drop trustProxy, or declare the proxy with " +
        "app({ behindProxy: { hops } | { cidrs } })."
    );
  }
  if (
    opts.connectionTimeoutMs !== undefined &&
    (!Number.isSafeInteger(opts.connectionTimeoutMs) || opts.connectionTimeoutMs < 0)
  ) {
    throw new Error(
      `serve(): connectionTimeoutMs must be a finite, non-negative integer; got ${String(opts.connectionTimeoutMs)}. ` +
        "NaN or a negative value would disable the slowloris timeouts."
    );
  }
  if (opts.connectionTimeoutMs === 0 && app.getSecurityPosture().production) {
    app.log.warn(
      { event: "serve.timeouts_disabled" },
      "serve({ connectionTimeoutMs: 0 }) disables the header and request socket timeouts in " +
        "production, so slowloris clients can hold connections open indefinitely."
    );
  }
  const requestedBufferCap =
    typeof opts.bufferedBodyMaxBytes === "number" && opts.bufferedBodyMaxBytes >= 0
      ? opts.bufferedBodyMaxBytes
      : DEFAULT_BUFFERED_BODY_MAX_BYTES;
  // Pre-buffering also answers `Expect: 100-continue` immediately. A declared
  // length above the app body limit but under the 256 KiB buffer cap used to
  // take that path: the client was told to send a body the route then rejected
  // with 413, and the adapter had already allocated it. Cap the fast path at
  // the app limit so that window stays on the deferred-solicit path.
  const bufferedBodyMaxBytes = Math.min(
    requestedBufferCap,
    app.getSecurityPosture().bodyLimitBytes,
  );
  if (
    opts.bufferedBodyBudgetBytes !== undefined &&
    !(Number.isFinite(opts.bufferedBodyBudgetBytes) && opts.bufferedBodyBudgetBytes >= 0)
  ) {
    throw new TypeError("serve(): bufferedBodyBudgetBytes must be a finite non-negative number");
  }
  if (opts.backlog !== undefined && !(Number.isInteger(opts.backlog) && opts.backlog > 0)) {
    throw new TypeError("serve(): backlog must be a positive integer");
  }
  // Declared bytes still available for in-progress pre-buffers.
  let bufferBudgetFree = opts.bufferedBodyBudgetBytes ?? DEFAULT_BUFFERED_BODY_BUDGET_BYTES;
  const connectionTimeoutMs = opts.connectionTimeoutMs ?? 30_000;
  // Node only *enforces* `headersTimeout` / `requestTimeout` when its periodic
  // connection checker runs, and that checker's default interval is 30s. With
  // the default interval a slowloris that never completes its headers — idle
  // OR trickling a byte at a time — survives until the next 30s sweep, far
  // past the configured timeout, holding a socket open the whole time. Polling
  // at a fraction of the timeout (bounded to [1s, 5s]) makes the configured
  // timeout actually honored, so a stalled connection is reaped with `408`
  // close to when it should be. Skipped only when timeouts are disabled
  // (`connectionTimeoutMs: 0`), where there is nothing to reap.
  const connectionsCheckingInterval =
    connectionTimeoutMs > 0
      ? Math.max(1_000, Math.min(5_000, Math.floor(connectionTimeoutMs / 2)))
      : undefined;
  // Bodies being pre-buffered, swept for stalls on one shared timer so the
  // POST hot path pays a Set add/delete instead of a timer per request.
  const stalledBuffers: PendingBufferSet = new Set();
  const stallSweep = setInterval(() => {
    if (stalledBuffers.size === 0) return;
    const now = Date.now();
    for (const pending of stalledBuffers) if (pending.deadlineMs <= now) pending.stall();
  }, PREBUFFER_STALL_SWEEP_MS);
  stallSweep.unref();
  const handleRequest = (
    req: IncomingMessage,
    res: ServerResponse,
    onBodyPull?: () => void
  ): void => {
    // Node's HTTP parser *silently truncates* headers past
    // `server.maxHeadersCount` instead of rejecting the request (llhttp
    // semantics — verified live against Node 24). See
    // {@link isAtOrOverParserHeaderCap}. Cost: two property reads + compare.
    // A socket whose write side is closed is only being drained after a
    // `Connection: close` answer (see closeAfterUnreadBody). Never run a
    // request pipelined behind it: its response could not be delivered.
    if (req.socket.writableEnded) {
      req.socket.destroy();
      return;
    }
    const headerCap = server.maxHeadersCount ?? 0;
    if (isAtOrOverParserHeaderCap(req, headerCap)) {
      writeHeadersTooLarge(res, headerCap);
      return;
    }
    // GET/HEAD: no body work, dispatch directly. Keep this first so the GET
    // hot path doesn't pay for any of the buffering bookkeeping below.
    const method = req.method;
    if (method === "GET" || method === "HEAD" || method === undefined) {
      // A GET/HEAD that declares a body is never read by the app, and on a
      // keep-alive socket Node would drain it after the response with no
      // bound. Answer it, then close the connection instead of draining.
      const headers = req.headers;
      const declaredLength = headers["content-length"];
      if (
        headers["transfer-encoding"] !== undefined ||
        (declaredLength !== undefined && declaredLength !== "0")
      ) {
        closeAfterUnreadBody(req, res);
      }
      dispatchToApp(app, req, res, trustProxy, undefined, onBodyPull);
      return;
    }
    // Refuse Fetch-forbidden methods (CONNECT/TRACE/TRACK) before building a
    // `Request` — `new Request` throws a `TypeError` for them, which would
    // otherwise be caught and reported as a generic 500 instead of a clean,
    // intentional method refusal. Placed after the GET/HEAD fast path so the
    // hot path never pays for this check.
    if (FETCH_FORBIDDEN_METHODS.has(method.toUpperCase())) {
      writeMethodRefused(res);
      return;
    }
    // POST/PUT/PATCH/DELETE with a small known content-length: pre-buffer
    // bytes from the Node socket directly so the Request constructor gets a
    // Uint8Array body instead of `Readable.toWeb(req)`. This skips the
    // WHATWG-stream adapter that dominates POST throughput on Node.
    // Skip pre-buffering when `onBodyPull !== undefined` (`Expect: 100-continue`):
    // an RFC 9110 client withholds its body until `100 Continue` arrives, and
    // the server must not solicit that body before route matching, auth/WAF/rate
    // `preBody` hooks, and `Content-Length` / `Content-Encoding` checks pass.
    const cl = req.headers["content-length"];
    const n = cl ? Number(cl) : NaN;
    if (
      onBodyPull === undefined &&
      Number.isFinite(n) &&
      n >= 0 &&
      n <= bufferedBodyMaxBytes
    ) {
      if (n > bufferBudgetFree) {
        // Budget spent (a burst, or many clients parking bodies): do not read
        // this one ahead of the app. Dispatch now with a body that touches the
        // socket only when something reads it, so `preBody` auth answers first.
        dispatchToApp(app, req, res, trustProxy, undefined, undefined, true);
        return;
      }
      bufferBudgetFree -= n;
      bufferRequestBody(req, n, stalledBuffers).then(
        // `undefined`: the body stalled, so it was put back on the socket and
        // the app reads it as a stream after its `preBody` hooks have run.
        (bytes) => {
          bufferBudgetFree += n;
          dispatchToApp(app, req, res, trustProxy, bytes, onBodyPull);
        },
        (e) => {
          bufferBudgetFree += n;
          writeAdapterError(res, e);
        }
      );
      return;
    }
    dispatchToApp(app, req, res, trustProxy, undefined, onBodyPull);
  };
  const server = createServer(
    {
      maxHeaderSize: opts.maxHeaderBytes ?? 16 * 1024,
      ...(connectionsCheckingInterval !== undefined ? { connectionsCheckingInterval } : {}),
    },
    handleRequest
  );

  // `Expect: 100-continue`: hold the interim response until the framework
  // actually reaches for the body.
  //
  // Node's default is to answer `100 Continue` for anyone who asks, which
  // solicits a body the framework may be about to refuse outright (404/405,
  // 401/403/429 in `preBody`, 415 unsupported Content-Type/Encoding, or 413
  // over `bodyLimitBytes`). Deferring the `100` to the first actual body pull
  // ensures perimeter and auth checks run first and keeps `Expect` and
  // non-`Expect` outcomes identical across every route and `Content-Length`.
  server.on("checkContinue", (req, res) => {
    let sent = false;
    handleRequest(req, res, () => {
      if (sent || res.headersSent || res.writableEnded) return;
      sent = true;
      res.writeContinue();
    });
  });

  server.requestTimeout = connectionTimeoutMs;
  server.headersTimeout = connectionTimeoutMs;
  server.keepAliveTimeout = 5_000;
  // Native parser-level header-count cap. Drops header-count floods (the
  // "HTTP/2 Bomb" amplification dimension) before they become a Request.
  // `0` opts out and restores Node's unbounded-ish default (2000).
  const maxHeaderCount = opts.maxHeaderCount;
  server.maxHeadersCount =
    typeof maxHeaderCount === "number" && maxHeaderCount >= 0 ? maxHeaderCount : 100;
  // Connection-layer admission control. Reject overflow sockets at accept time
  // rather than queuing them into the event loop under overload.
  if (typeof opts.maxConnections === "number" && opts.maxConnections > 0) {
    server.maxConnections = opts.maxConnections;
  }
  const wsSockets = new Set<Duplex>();
  if (app.webSocketRoutes.size > 0) {
    server.on("upgrade", (req, socket, head) => {
      wsSockets.add(socket as Duplex);
      (socket as Duplex).on("close", () => wsSockets.delete(socket as Duplex));
      // Same llhttp truncation blind spot as handleRequest: upgrades never
      // pass through the request listener or App.dispatch, so the portable
      // maxHeaderCount guard never runs. Refuse at the parser cap before
      // any Headers construction / 101 handshake.
      const headerCap = server.maxHeadersCount ?? 0;
      if (isAtOrOverParserHeaderCap(req, headerCap)) {
        try {
          writeUpgradeError(socket as Duplex, 431, "Request Header Fields Too Large");
        } catch {
          /* socket already closed */
        }
        return;
      }
      // Safety net: a rejection here would otherwise be unhandled and, under
      // the production crash-on-unhandledRejection posture, kill the process
      // from a single malformed upgrade request.
      handleUpgrade(app, req, socket as Duplex, head, trustProxy).catch((err) => {
        app.log.error({ err }, "WebSocket upgrade failed");
        try {
          writeUpgradeError(socket as Duplex, 400, "Bad Request");
        } catch {
          /* socket already closed */
        }
        (socket as Duplex).destroy();
      });
    });
  }
  const requestedPort = opts.port ?? 3000;
  if (opts.backlog === undefined) server.listen(requestedPort, opts.hostname ?? "0.0.0.0");
  else server.listen(requestedPort, opts.hostname ?? "0.0.0.0", opts.backlog);
  // Open sockets, tracked per connection (never per request) so shutdown can
  // close the ones that are owed nothing; see close().
  const openSockets = new Set<Duplex>();
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });
  // Kill idle keep-alive sockets immediately when draining begins.
  // In-flight requests keep their socket because Node's
  // `closeIdleConnections()` is a no-op for sockets with an in-flight request.
  app._registerIdleConnectionCloseHook(() => {
    const s = server as Server & { closeIdleConnections?: () => void };
    if (typeof s.closeIdleConnections === "function") {
      s.closeIdleConnections();
    }
    // A body still arriving can only be answered `503` now, so answer it
    // without waiting for the rest.
    for (const pending of stalledBuffers) pending.stall();
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    const budgetMs = opts.shutdownTimeoutMs ?? 10_000;
    const deadline = Date.now() + budgetMs;
    await app.shutdown(budgetMs);
    for (const sock of wsSockets) sock.destroy();
    wsSockets.clear();
    await new Promise<void>((resolve, reject) => {
      let force: ReturnType<typeof setTimeout> | undefined;
      server.close((err) => {
        clearTimeout(force);
        clearInterval(stallSweep);
        if (err) reject(err);
        else resolve();
      });
      // `server.close()` closes idle connections and waits for the rest, and
      // it also stops Node's header and request timeout checks. A client
      // holding a half-sent request head would then keep the process alive
      // until the platform kills it. That connection is owed nothing (were
      // the request ever completed it would be answered `503`), so close it.
      for (const socket of openSockets) {
        if (!owesResponse(socket)) socket.destroy();
      }
      // The rest have a response still being written. They get what is left
      // of the shutdown budget, and then they are closed as well.
      force = setTimeout(
        () => {
          if (openSockets.size === 0) return;
          app.log.warn(
            { connections: openSockets.size },
            "DaloyJS shutdown budget spent; closing the remaining connections"
          );
          for (const socket of openSockets) socket.destroy();
        },
        Math.max(0, deadline - Date.now())
      );
    });
  };
  if (opts.handleSignals !== false) {
    const onSignal = (sig: string) => {
      app.log.info({ sig }, "DaloyJS received signal, shutting down");
      void close().then(() => process.exit(0));
    };
    process.once("SIGTERM", () => onSignal("SIGTERM"));
    process.once("SIGINT", () => onSignal("SIGINT"));
  }
  return {
    server,
    get port() {
      const address = server.address();
      return address !== null && typeof address === "object" ? address.port : requestedPort;
    },
    close,
  };
}

/**
 * Whether `socket` still has something coming from this server: a request
 * head has arrived and its response is not finished, or the socket is
 * already closing on its own (the lingering close after an early answer).
 * Reads `socket._httpMessage`, the response node:http keeps on a socket while
 * one is outstanding.
 *
 * @param socket - An open connection of the HTTP server.
 * @returns `false` for a connection shutdown may close at once.
 */
function owesResponse(socket: Duplex): boolean {
  if (socket.writableEnded) return true;
  return (socket as { _httpMessage?: unknown })._httpMessage != null;
}

/**
 * Default pre-buffer ceiling for the Node adapter. 256 KiB is a compromise:
 * large enough that the vast majority of JSON / form requests stay on the
 * fast (Uint8Array) path, small enough that N concurrent in-flight bodies
 * don't pin huge amounts of memory. Override via
 * {@link NodeServerOptions.bufferedBodyMaxBytes}. The actual security cap
 * on body size remains `App.bodyLimitBytes`.
 */
const DEFAULT_BUFFERED_BODY_MAX_BYTES = 256 * 1024;

/**
 * Default ceiling on the declared bytes held in pre-buffered request bodies at
 * once, across all connections: 32 MiB. See
 * {@link NodeServerOptions.bufferedBodyBudgetBytes}.
 */
const DEFAULT_BUFFERED_BODY_BUDGET_BYTES = 32 * 1024 * 1024;

function dispatchToApp(
  app: App,
  req: IncomingMessage,
  res: ServerResponse,
  trustProxy: boolean,
  bufferedBody: Uint8Array | undefined,
  onBodyPull?: () => void,
  deferBody?: boolean
): void {
  let request: Request;
  try {
    request = toWebRequest(req, res, trustProxy, bufferedBody, onBodyPull, deferBody);
  } catch (e) {
    writeAdapterError(res, e);
    return;
  }
  // Fulfil the conn-info contract: the immediate TCP peer, so
  // `getConnInfo` / `resolveClientIp` / `behindProxy` and WAF client-IP
  // attribution work on Node. Never derived from spoofable headers.
  setConnInfo(request, {
    remoteAddress: req.socket.remoteAddress,
    remotePort: req.socket.remotePort,
    tls: (req.socket as { encrypted?: boolean }).encrypted === true,
  });
  attachClientCertificate(req, request);
  const responseOrPromise = app.fetch(request);
  if (responseOrPromise instanceof Promise) {
    responseOrPromise.then(
      (response) => {
        try {
          if (!req.complete) closeAfterUnreadBody(req, res);
          const sent = sendWebResponse(response, res);
          if (sent instanceof Promise) sent.catch((e) => writeAdapterError(res, e));
        } catch (e) {
          writeAdapterError(res, e);
        }
      },
      (e) => writeAdapterError(res, e)
    );
  } else {
    try {
      if (!req.complete) closeAfterUnreadBody(req, res);
      const sent = sendWebResponse(responseOrPromise, res);
      if (sent instanceof Promise) sent.catch((e) => writeAdapterError(res, e));
    } catch (e) {
      writeAdapterError(res, e);
    }
  }
}

/**
 * How long the adapter waits for a pre-buffered body to finish arriving before
 * it stops buffering and hands the request to the app as a stream. A body that
 * fits the pre-buffer normally arrives with its headers, so only a slow or
 * stalling client reaches this.
 */
const PREBUFFER_STALL_MS = 500;
/** Interval of the shared stall sweep; a stalled body waits at most this much longer. */
const PREBUFFER_STALL_SWEEP_MS = 250;

/** One in-progress pre-buffer the stall sweep can interrupt. */
interface PendingBuffer {
  /** `Date.now()` after which the body counts as stalled. */
  readonly deadlineMs: number;
  /** Stop buffering and resolve the read with `undefined`. */
  stall(): void;
}
type PendingBufferSet = Set<PendingBuffer>;

/**
 * Close the connection after a response that leaves request bytes unread: the
 * app answered while the body was still arriving (an early `401`, `413`,
 * `408`, ...), or a GET/HEAD declared a body nobody reads.
 *
 * Left alone, Node keeps the socket and drains the rest of the upload, however
 * slowly it comes. Marking the response `Connection: close` stops that, but
 * Node then destroys the socket the moment the response is flushed, and
 * closing with request bytes unread sends a TCP reset. A reset can make a
 * client discard the response it has not read yet (it sees "connection reset"
 * instead of the `413`).
 *
 * So this is a lingering close: the write side is closed (the client gets the
 * response, then FIN), incoming bytes keep being discarded, and the socket is
 * destroyed after {@link UNREAD_BODY_GRACE_MS} or as soon as the client closes.
 * `handleRequest` refuses any request pipelined behind it on that socket. When
 * the whole body has arrived by the time the response is flushed there is
 * nothing unread, and the socket closes at once as Node would do itself.
 *
 * @param req - The request whose body is not (or not yet) fully received.
 * @param res - The response about to be written; headers must not be sent yet.
 */
function closeAfterUnreadBody(req: IncomingMessage, res: ServerResponse): void {
  if (res.headersSent) return;
  res.setHeader("connection", "close");
  const socket = req.socket;
  // Once the response is out Node discards the rest of the body without
  // ending or failing the request stream, so a body read the app left running
  // (one its deadline gave up on, say) would wait forever and keep the
  // request's concurrency slot. Fail the stream when the connection is gone.
  socket.once("close", () => {
    if (!req.destroyed) req.destroy();
  });
  // Node calls `socket.destroySoon()` once a `Connection: close` response has
  // finished. Stand in for that one call on this one socket.
  socket.destroySoon = () => {
    delete (socket as { destroySoon?: () => void }).destroySoon;
    if (req.complete) {
      socket.destroySoon();
      return;
    }
    socket.end();
    const timer = setTimeout(() => socket.destroy(), UNREAD_BODY_GRACE_MS);
    timer.unref?.();
    socket.once("close", () => clearTimeout(timer));
  };
}

/**
 * Read a declared-length request body into one `Uint8Array` before the app is
 * invoked (the Node POST fast path).
 *
 * Security: the read happens before route matching and before any `preBody`
 * hook, so it must not let an unauthenticated client hold memory or outlast
 * `requestTimeoutMs`. A body still incomplete after {@link PREBUFFER_STALL_MS}
 * is put back on the stream with `unshift()` and the promise resolves
 * `undefined`; the caller then dispatches on the streaming path, where auth
 * runs first and the app's request timeout covers the rest of the read.
 *
 * @param req - The incoming Node request.
 * @param expected - The declared `Content-Length`.
 * @param pending - The server's set of in-progress reads, swept for stalls.
 * @returns The body bytes, or `undefined` when the body stalled.
 * @throws Rejects when the client sends more than `expected` bytes or the
 *   request errors or aborts.
 */
function bufferRequestBody(
  req: IncomingMessage,
  expected: number,
  pending: PendingBufferSet
): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    // Lazy allocation + single-chunk zero-copy fast path:
    // - Do NOT allocate `Buffer.alloc(expected)` on header arrival (which would
    //   let a Slowloris client sending `Content-Length: 262144` and 0 body bytes
    //   pin 256 KiB of zeroed memory per socket before sending a single byte).
    // - When the entire body arrives in a single TCP segment (the common case
    //   for JSON API requests), return a zero-copy `Uint8Array` view over that
    //   chunk without allocating or copying.
    // - Only allocate `Buffer.alloc(expected)` if a second chunk arrives.
    let firstChunk: Buffer | null = null;
    let out: Buffer | null = null;
    let received = 0;
    let settled = false;
    const onData = (chunk: Buffer) => {
      if (settled) return;
      const next = received + chunk.length;
      if (next > expected) {
        settled = true;
        cleanup();
        req.destroy();
        reject(new Error("Request body exceeded declared Content-Length"));
        return;
      }
      if (firstChunk === null) {
        firstChunk = chunk;
      } else {
        if (out === null) {
          out = Buffer.alloc(expected);
          firstChunk.copy(out, 0);
        }
        chunk.copy(out, received);
      }
      received = next;
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (received === 0 || firstChunk === null) {
        resolve(new Uint8Array(0));
        return;
      }
      if (out === null) {
        resolve(new Uint8Array(firstChunk.buffer, firstChunk.byteOffset, firstChunk.byteLength));
        return;
      }
      // Trust Content-Length: if the client under-delivered we still
      // resolve the prefix actually received (matches prior behavior).
      const buf = received === expected ? out : out.subarray(0, received);
      resolve(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    };
    const onErr = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const entry: PendingBuffer = {
      deadlineMs: Date.now() + PREBUFFER_STALL_MS,
      stall: () => {
        if (settled) return;
        settled = true;
        cleanup();
        req.pause();
        // Hand back what was read so the streaming path sees the whole body.
        if (out !== null) req.unshift(out.subarray(0, received));
        else if (firstChunk !== null) req.unshift(firstChunk);
        resolve(undefined);
      },
    };
    const cleanup = () => {
      pending.delete(entry);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onErr);
      req.off("aborted", onErr);
    };
    pending.add(entry);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onErr);
    req.on("aborted", onErr as any);
  });
}

/**
 * Minimal structural view of the `tls.TLSSocket` members the adapter touches,
 * so the mTLS plumbing stays free of a hard `node:tls` import on the hot path.
 */
interface TlsSocketLike {
  encrypted?: boolean;
  authorized?: boolean;
  getPeerCertificate?: (detailed?: boolean) => PeerCertificateLike;
}

/**
 * Attach the TLS client certificate (if any) to the web `Request` so
 * `clientCertAuth()` can enforce a mutual-TLS identity. The read is deferred
 * behind a lazy thunk and only happens when a guarded route actually inspects
 * the certificate, so plain-HTTP and ordinary TLS requests pay nothing beyond a
 * single `encrypted` boolean check. Only runs when the peer socket is a
 * `TLSSocket` exposing `getPeerCertificate`.
 */
function attachClientCertificate(req: IncomingMessage, request: Request): void {
  const sock = req.socket as unknown as TlsSocketLike;
  if (!sock.encrypted || typeof sock.getPeerCertificate !== "function") return;
  setClientCertificate(request, () => {
    const raw = sock.getPeerCertificate!(true);
    return normalizePeerCertificate(raw, sock.authorized === true);
  });
}

/**
 * Methods the WHATWG Fetch standard forbids on a `Request` (`CONNECT`,
 * `TRACE`, `TRACK`). `new Request(url, { method })` throws a `TypeError` for
 * these, so the Node adapter refuses them *before* constructing a `Request` —
 * otherwise that `TypeError` surfaces as a generic `500` instead of a
 * deliberate method refusal. Refusing `TRACE`/`TRACK` also closes Cross-Site
 * Tracing, and `CONNECT` has no meaning for an origin server, so a categorical
 * refusal is the correct secure default. (`CONNECT` is normally routed to
 * Node's `connect` event rather than the request listener; it is included here
 * defensively for runtimes/proxies that surface it as a normal request.)
 */
const FETCH_FORBIDDEN_METHODS: ReadonlySet<string> = new Set(["CONNECT", "TRACE", "TRACK"]);

/**
 * True when Node's parser has retained at least `headerCap` raw header fields.
 * At the cap a truncated flood is indistinguishable from a legitimate request
 * sitting exactly on the limit (llhttp drops excess fields instead of 431).
 * A non-positive `headerCap` disables the check (`maxHeaderCount: 0`).
 */
function isAtOrOverParserHeaderCap(req: IncomingMessage, headerCap: number): boolean {
  return headerCap > 0 && req.rawHeaders.length / 2 >= headerCap;
}

/**
 * Refuse a request whose raw header-field count reached the parser cap —
 * indistinguishable from a flood that llhttp silently truncated. Mirrors
 * {@link writeMethodRefused}'s RFC 9457 problem+json shape; `Connection: close`
 * avoids reusing a socket whose remaining header fields were discarded.
 *
 * @param res - The Node {@link ServerResponse} to write the refusal to.
 * @param cap - The effective parser header-count cap, echoed in the `detail`.
 */
function writeHeadersTooLarge(res: ServerResponse, cap: number): void {
  if (res.headersSent) return;
  res.statusCode = 431;
  res.setHeader("content-type", "application/problem+json");
  res.setHeader("connection", "close");
  res.end(
    JSON.stringify({
      type: "https://daloyjs.dev/errors/request-header-fields-too-large",
      title: "Request Header Fields Too Large",
      status: 431,
      detail: `Request reached the parser header-count cap (${cap}); excess fields would have been silently dropped.`,
    })
  );
}

/**
 * Refuse a Fetch-forbidden HTTP method with a spec-correct `501 Not
 * Implemented`. `501` is more accurate than `405` here because the method is
 * unsupported for *every* resource (not just the matched route), and unlike
 * `405` it does not require an `Allow` header the adapter cannot compute before
 * routing. Mirrors {@link writeAdapterError}'s RFC 9457 problem+json shape;
 * `Connection: close` avoids reusing a socket whose (illegal) request body was
 * never drained.
 *
 * @param res - The Node {@link ServerResponse} to write the refusal to.
 */
function writeMethodRefused(res: ServerResponse): void {
  if (res.headersSent) return;
  res.statusCode = 501;
  res.setHeader("content-type", "application/problem+json");
  res.setHeader("connection", "close");
  res.end(
    JSON.stringify({
      type: "https://daloyjs.dev/errors/not-implemented",
      title: "Not Implemented",
      status: 501,
    })
  );
}

function writeAdapterError(res: ServerResponse, e: unknown): void {
  if (!res.headersSent) {
    const clientError = e instanceof BadRequestError;
    res.statusCode = clientError ? 400 : 500;
    res.setHeader("content-type", "application/problem+json");
    res.end(
      JSON.stringify({
        type: clientError
          ? "https://daloyjs.dev/errors/bad-request"
          : "https://daloyjs.dev/errors/internal",
        title: clientError ? "Bad Request" : "Internal Server Error",
        status: clientError ? 400 : 500,
      })
    );
  } else {
    res.destroy(e as Error);
  }
}

/**
 * Build the abort reason used when the client goes away mid-request: an
 * `AbortError` `DOMException`, the same shape `fetch()` rejects with, so
 * downstream code that already treats `AbortError` as cancellation needs no
 * special case.
 */
function clientDisconnectedReason(): DOMException {
  return new DOMException("Client disconnected before the response completed", "AbortError");
}

/**
 * Abort `controller` when the client disconnects before the response has been
 * fully written. Node emits `close` on the `ServerResponse` both after a normal
 * finish and on a premature socket teardown; only the latter (`writableFinished`
 * still `false`) is a disconnect. A response that already finished is left
 * alone, and one that already closed early aborts immediately.
 *
 * @param res - The Node response whose lifetime bounds the request.
 * @param controller - The controller backing the request's `signal`.
 */
function watchClientDisconnect(res: ServerResponse, controller: AbortController): void {
  if (res.writableFinished) return;
  if (res.closed) {
    controller.abort(clientDisconnectedReason());
    return;
  }
  res.once("close", () => {
    if (!res.writableFinished) controller.abort(clientDisconnectedReason());
  });
}

/**
 * Lazily-materializing stand-in for an incoming WHATWG `Request`.
 *
 * Constructing a real (undici) `Request` costs ~4µs for GET and far more for
 * POST-with-body (the constructor wraps the body bytes in a WHATWG
 * `ReadableStream` that DaloyJS then bypasses anyway via the
 * `DALOY_REQUEST_RAW_BODY` fast path). The dispatch hot path only ever reads
 * `url`, `method`, `headers`, `signal`, and the raw-body symbol — so this
 * shell carries those directly and defers the real `Request` until one of the
 * less common surfaces (`json()`, `clone()`, `body`, `formData()`, …) is
 * actually touched.
 *
 * Fidelity notes:
 * - `instanceof Request` holds (prototype chain is re-rooted onto
 *   `Request.prototype`), and every WHATWG method/getter is overridden here,
 *   so nothing hits undici's brand-checked prototype accessors.
 * - `signal` is a lazily-created per-instance `AbortSignal`. The framework
 *   aborts it (via the {@link DALOY_REQUEST_ABORT} hook) when the request
 *   exceeds `requestTimeoutMs`, and the adapter aborts it with an `AbortError`
 *   when the client disconnects before the response finished (see
 *   {@link watchClientDisconnect}), so a handler that forwards
 *   `ctx.request.signal` to downstream `fetch`/DB/LLM calls sees them cancel in
 *   both cases. The `close` listener is only attached once `signal` is read, so
 *   requests that never observe it pay nothing.
 * - Passing this object directly to `fetch()` is not supported (undici
 *   brand-checks its input) — forward with `request.clone()` instead, which
 *   returns a real `Request`. This mirrors @hono/node-server's shim.
 *
 * Security parity: the `Headers` instance is built eagerly from `rawHeaders`
 * exactly as before, so the duplicate-singleton / reserved-header /
 * header-count guards in `App.dispatch` see the identical view they saw with
 * a real `Request`.
 */
/** Shared decoder for LightRequest's direct body reads. */
const LIGHT_TEXT_DECODER = new TextDecoder();

class LightRequest {
  #url: string;
  #method: string;
  #headers: Headers;
  #bodyBytes: Uint8Array | undefined;
  #real: Request | undefined;
  #controller: AbortController | undefined;
  #res: ServerResponse;
  /** Reason recorded by an abort that arrived before `signal` was ever read. */
  #pendingAbort: { reason: unknown } | undefined;

  constructor(
    url: string,
    method: string,
    headers: Headers,
    bodyBytes: Uint8Array | undefined,
    res: ServerResponse
  ) {
    this.#url = url;
    this.#method = method;
    this.#headers = headers;
    this.#bodyBytes = bodyBytes;
    this.#res = res;
  }

  /** Build (once) and return the real undici `Request` for rare surfaces. */
  #materialize(): Request {
    return (this.#real ??=
      this.#bodyBytes !== undefined
        ? new Request(this.#url, {
            method: this.#method,
            headers: this.#headers,
            body: this.#bodyBytes as BodyInit,
          })
        : new Request(this.#url, { method: this.#method, headers: this.#headers }));
  }

  get url(): string {
    return this.#url;
  }
  get method(): string {
    return this.#method;
  }
  get headers(): Headers {
    return this.#headers;
  }
  get signal(): AbortSignal {
    // Lazily created so only handlers that actually read `signal` pay for the
    // controller and the client-disconnect listener. The framework aborts it
    // via the DALOY_REQUEST_ABORT hook below when the request exceeds
    // `requestTimeoutMs`; watchClientDisconnect aborts it on client hang-up.
    let controller = this.#controller;
    if (controller === undefined) {
      controller = this.#controller = new AbortController();
      if (this.#pendingAbort !== undefined) controller.abort(this.#pendingAbort.reason);
      else watchClientDisconnect(this.#res, controller);
    }
    return controller.signal;
  }

  /**
   * Framework abort hook ({@link DALOY_REQUEST_ABORT}). Invoked by the core on
   * request timeout so `ctx.request.signal` fires for cooperative teardown.
   * When no handler has read `signal` yet, the reason is recorded so a later
   * read still observes an aborted signal.
   *
   * @param reason - Abort reason surfaced on `signal.reason` (a `TimeoutError`).
   */
  [DALOY_REQUEST_ABORT](reason: unknown): void {
    if (this.#controller !== undefined) this.#controller.abort(reason);
    else this.#pendingAbort ??= { reason };
  }
  get body(): ReadableStream<Uint8Array> | null {
    return this.#materialize().body;
  }
  get bodyUsed(): boolean {
    if (this.#real !== undefined) return this.#real.bodyUsed;
    return this.#directlyConsumed;
  }
  /**
   * Set when a body method served the pre-buffered bytes directly (no real
   * `Request` ever existed). Subsequent body reads reject with a `TypeError`
   * exactly like a consumed WHATWG body would.
   */
  #directlyConsumed = false;

  /**
   * Serve a body read straight from the pre-buffered bytes when possible.
   * Returns `undefined` when the caller must delegate to the materialized
   * real `Request` (no buffered bytes, or a real `Request` already owns the
   * body state). Enforces single-read semantics via {@link #directlyConsumed}.
   */
  #consumeBytes(): Uint8Array | undefined {
    if (this.#real !== undefined || this.#bodyBytes === undefined) return undefined;
    if (this.#directlyConsumed) {
      throw new TypeError("Body is unusable: Body has already been read");
    }
    this.#directlyConsumed = true;
    return this.#bodyBytes;
  }
  // Spec-constant getters: these are exactly the values undici assigns to a
  // server-side `new Request(url, { method, headers, body })`, hardcoded so
  // reading them does not force materialization.
  get cache(): RequestCache {
    return "default";
  }
  get credentials(): RequestCredentials {
    return "same-origin";
  }
  get destination(): RequestDestination {
    return "" as RequestDestination;
  }
  get integrity(): string {
    return "";
  }
  get keepalive(): boolean {
    return false;
  }
  get mode(): RequestMode {
    return "cors";
  }
  get redirect(): RequestRedirect {
    return "follow";
  }
  get referrer(): string {
    return "about:client";
  }
  get referrerPolicy(): ReferrerPolicy {
    return "" as ReferrerPolicy;
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    try {
      const bytes = this.#consumeBytes();
      if (bytes === undefined) return this.#materialize().arrayBuffer();
      // Copy: the underlying buffer is also the framework's raw-body cache.
      return Promise.resolve(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
      );
    } catch (e) {
      return Promise.reject(e);
    }
  }
  blob(): Promise<Blob> {
    return this.#materialize().blob();
  }
  bytes(): Promise<Uint8Array> {
    try {
      const bytes = this.#consumeBytes();
      if (bytes === undefined) return this.#materialize().bytes();
      return Promise.resolve(new Uint8Array(bytes));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  formData(): Promise<FormData> {
    return this.#materialize().formData();
  }
  json(): Promise<unknown> {
    try {
      const bytes = this.#consumeBytes();
      if (bytes === undefined) return this.#materialize().json();
      // JSON.parse (not the framework's safeJsonParse): request.json() is the
      // raw WHATWG surface, and its error semantics (SyntaxError rejection)
      // must match a real Request exactly. Framework-parsed bodies go through
      // readBody()/safeJsonParse and never hit this method.
      return Promise.resolve(JSON.parse(LIGHT_TEXT_DECODER.decode(bytes)));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  text(): Promise<string> {
    try {
      const bytes = this.#consumeBytes();
      if (bytes === undefined) return this.#materialize().text();
      return Promise.resolve(LIGHT_TEXT_DECODER.decode(bytes));
    } catch (e) {
      return Promise.reject(e);
    }
  }
  /**
   * Returns a real, fully-branded `Request` clone — safe to pass to `fetch()`.
   * Throws a `TypeError` if the body has already been read, per spec.
   */
  clone(): Request {
    if (this.#directlyConsumed) {
      throw new TypeError("Request body is already used");
    }
    return this.#materialize().clone();
  }
}
// `instanceof Request` must hold for handler code and the framework's own
// checks. Every own getter/method above shadows the brand-checked undici
// accessors, so the re-rooted chain is only consulted for identity.
Object.setPrototypeOf(LightRequest.prototype, Request.prototype);
// This adapter consumes responses via status/headers/DALOY_RAW_BODY only
// (see sendWebResponse), so serializeResult may skip the undici Response
// construction for requests dispatched through this shim. Set once on the
// prototype: zero per-request cost.
(LightRequest.prototype as unknown as Record<symbol, unknown>)[DALOY_LIGHT_RESPONSE_OK] = true;

/**
 * Real undici `Request` for streamed bodies (chunked, or a `Content-Length`
 * above the pre-buffer cap), with the same lazily-created, adapter-owned
 * `signal` as {@link LightRequest}: aborted by the `requestTimeoutMs` hook
 * ({@link DALOY_REQUEST_ABORT}) and by a client disconnect.
 *
 * Why a subclass rather than `new Request(url, { signal })`: passing a signal
 * makes undici follow it, which roughly doubles construction cost on this
 * path even when no handler ever reads `signal`. The prototype getter keeps
 * construction at parity and attaches the disconnect listener only on first
 * read. Body, `clone()`, and `instanceof Request` are undici's own.
 */
class StreamedRequest extends Request {
  #res: ServerResponse;
  #controller: AbortController | undefined;
  /** Reason recorded by an abort that arrived before `signal` was ever read. */
  #pendingAbort: { reason: unknown } | undefined;

  constructor(url: string, init: RequestInit, res: ServerResponse) {
    super(url, init);
    this.#res = res;
  }

  override get signal(): AbortSignal {
    let controller = this.#controller;
    if (controller === undefined) {
      controller = this.#controller = new AbortController();
      if (this.#pendingAbort !== undefined) controller.abort(this.#pendingAbort.reason);
      else watchClientDisconnect(this.#res, controller);
    }
    return controller.signal;
  }

  /**
   * Framework abort hook ({@link DALOY_REQUEST_ABORT}); see
   * {@link LightRequest}'s hook for the semantics.
   *
   * @param reason - Abort reason surfaced on `signal.reason` (a `TimeoutError`).
   */
  [DALOY_REQUEST_ABORT](reason: unknown): void {
    if (this.#controller !== undefined) this.#controller.abort(reason);
    else this.#pendingAbort ??= { reason };
  }
}

function toWebRequest(
  req: IncomingMessage,
  res: ServerResponse,
  trustProxy: boolean,
  bufferedBody?: Uint8Array,
  onBodyPull?: () => void,
  deferBody?: boolean
): Request {
  // `onBodyPull` (deferred `Expect: 100-continue`) is wired two ways: onto the
  // finished Request as DALOY_REQUEST_BODY_SOLICIT, which schema-parsed routes
  // fire after their 415/413 checks, and onto the body stream via
  // {@link soliciting}, which fires on the first *consumer* read so every other
  // reader (raw-body handlers, requestDecompression, MCP) also gets its `100`.
  // The wrapper uses a zero high-water mark so constructing the Request — which
  // an eagerly-pulling stream would otherwise trigger — solicits nothing.
  const reqHeaders = req.headers;
  const origin = requestOrigin(req, trustProxy);
  if (origin === undefined) {
    throw new BadRequestError("Invalid request target or Host header");
  }
  const url = `${origin}${normalizeRequestTarget(req.url)}`;
  // Reject malformed Host / request-target combinations at the adapter
  // boundary instead of letting the invalid URL propagate as a 500 later.
  // URL.canParse applies WHATWG validation without allocating and immediately
  // discarding a URL object on every request.
  if (!URL.canParse(url)) {
    throw new BadRequestError("Invalid request target or Host header");
  }
  // Build headers from `rawHeaders` (a flat [k0,v0,k1,v1,...] array) instead
  // of the parsed `req.headers` object. This matches @hono/node-server's
  // `newHeadersFromIncoming`: one `new Headers([[k,v],...])` constructor
  // call rather than N `headers.set()` calls. It is also stricter for
  // duplicate-Host smuggling — Node coalesces some singleton headers down
  // to the first value on `req.headers`, but `rawHeaders` preserves every
  // occurrence so `assertNoDuplicateSingletonHeaders` actually sees them.
  // Skip HTTP/2 pseudo-headers (leading ':') defensively, even though
  // node:http's createServer is HTTP/1.1 only today.
  const rawHeaders = req.rawHeaders;
  const headerPairs: Array<[string, string]> = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const k = rawHeaders[i]!;
    if (k.charCodeAt(0) === 58 /* ':' */) continue;
    headerPairs.push([k, rawHeaders[i + 1]!]);
  }
  const headers = new Headers(headerPairs);
  const method = req.method ?? "GET";
  if (method === "GET" || method === "HEAD") {
    // LightRequest: skips the ~4µs undici Request constructor on the GET
    // hot path. Headers are still built eagerly above, so every header
    // guard sees the same view as before.
    return new LightRequest(url, method, headers, undefined, res) as unknown as Request;
  }
  if (bufferedBody !== undefined) {
    // LightRequest with the pre-buffered bytes: skips the (much more
    // expensive) body-wrapping undici Request constructor. The bytes are
    // stashed via DALOY_REQUEST_RAW_BODY so readBodyLimited (and any other
    // internal body reader) skips the WHATWG ReadableStream reader loop.
    // The adapter has already enforced BUFFERED_BODY_MAX_BYTES +
    // Content-Length here; readBodyLimited re-checks against the caller's
    // limit.
    const req2 = new LightRequest(url, method, headers, bufferedBody, res) as unknown as Request;
    (req2 as unknown as Record<symbol, unknown>)[DALOY_REQUEST_RAW_BODY] = bufferedBody;
    return req2;
  }
  const body =
    deferBody === true
      ? deferredBody(req)
      : onBodyPull === undefined
        ? (Readable.toWeb(req) as ReadableStream<Uint8Array>)
        : soliciting(Readable.toWeb(req) as ReadableStream<Uint8Array>, onBodyPull);
  const streamed = new StreamedRequest(
    url,
    {
      method,
      headers,
      body,
      duplex: "half",
    } as RequestInit,
    res
  );
  if (onBodyPull !== undefined) {
    (streamed as unknown as { [DALOY_REQUEST_BODY_SOLICIT]?: () => void })[
      DALOY_REQUEST_BODY_SOLICIT
    ] = onBodyPull;
  }
  return streamed;
}

/**
 * A request body that leaves the socket alone until a consumer reads it.
 *
 * `Readable.toWeb(req)` starts pulling as soon as it is created and holds up
 * to a high-water mark of body bytes per request before anyone asks. Used for
 * requests over the pre-buffer budget, where that eager read is exactly the
 * memory an unauthenticated client must not be able to claim: here the bridge
 * is created on the first read, so an early `401` leaves the bytes unread.
 *
 * @param req - The incoming Node request.
 * @returns A zero-high-water-mark stream over the request body.
 */
function deferredBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= (Readable.toWeb(req) as ReadableStream<Uint8Array>).getReader();
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader?.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Wrap a request body stream so `onFirstPull` runs once, on the consumer's
 * first read, before any byte is requested from `source`.
 *
 * Used only for deferred `Expect: 100-continue` requests: the interim `100`
 * must be sent when (and only when) something actually reads the body. A
 * high-water mark of `0` keeps the stream from pulling at construction, so
 * `new Request(...)` and body-less refusals (413/415/401) never solicit.
 * Cancelling the wrapper cancels `source`.
 */
function soliciting(
  source: ReadableStream<Uint8Array>,
  onFirstPull: () => void
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let solicited = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!solicited) {
          solicited = true;
          onFirstPull();
        }
        const { value, done } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 }
  );
}

function firstHeader(v: string | string[] | undefined): string | undefined {
  if (v === undefined) return undefined;
  const raw = Array.isArray(v) ? v[0] : v;
  if (raw === undefined) return undefined;
  const comma = raw.indexOf(",");
  return (comma === -1 ? raw : raw.slice(0, comma)).trim() || undefined;
}

/**
 * Build `scheme://authority` for an incoming request, or `undefined` when the
 * Host (or trusted `X-Forwarded-Host`) is not a plain `host[:port]`.
 *
 * The authority is spliced into the request URL as a raw string. A Host such
 * as `h\health?` parses as a valid WHATWG URL whose pathname differs from the
 * request-target the router matched, which let `except()` and other
 * `new URL(...)` consumers see an exempt path while a protected route ran.
 * Only `A-Z a-z 0-9 . - _ :` and a bracketed IPv6 literal are accepted.
 * A trusted `X-Forwarded-Proto` other than `http`/`https` falls back to the
 * socket's own scheme.
 */
function requestOrigin(req: IncomingMessage, trustProxy: boolean): string | undefined {
  const forwardedHost = trustProxy ? firstHeader(req.headers["x-forwarded-host"]) : undefined;
  const host = forwardedHost ?? req.headers.host ?? "localhost";
  if (!isPlainAuthority(host)) return undefined;
  const forwardedProto = trustProxy
    ? firstHeader(req.headers["x-forwarded-proto"])?.toLowerCase()
    : undefined;
  const proto =
    forwardedProto === "http" || forwardedProto === "https"
      ? forwardedProto
      : (req.socket as { encrypted?: boolean }).encrypted
        ? "https"
        : "http";
  return `${proto}://${host}`;
}

/**
 * Normalize a raw Node request-target to origin-form `path[?query]`.
 *
 * The result must be exactly what WHATWG URL parsing would produce, because
 * the router matches the raw path via `getPathnameFast` while middleware such
 * as `except()`, tenancy and the WAF re-parse `request.url`. Absolute-form
 * targets and origin-form targets that URL parsing would rewrite (see
 * {@link pathNeedsCanonicalization}) are round-tripped through `URL`; the
 * common case is returned untouched.
 */
function normalizeRequestTarget(target: string | undefined): string {
  const raw = target && target.length > 0 ? target : "/";
  if (raw.charCodeAt(0) === 47 /* / */) {
    return pathNeedsCanonicalization(raw) ? canonicalOriginForm(raw) : raw;
  }
  // Absolute-form: the scheme is case-insensitive (`HTTP://h/x` is valid).
  const head = raw.slice(0, 8).toLowerCase();
  if (head.startsWith("http://") || head.startsWith("https://")) {
    try {
      const url = new URL(raw);
      return `${url.pathname}${url.search}`;
    } catch {
      return "/";
    }
  }
  // Anything else (`?q`, a bare segment, a foreign scheme) is treated as a
  // relative path and gets the same canonicalization as origin-form.
  const prefixed = `/${raw}`;
  return pathNeedsCanonicalization(prefixed) ? canonicalOriginForm(prefixed) : prefixed;
}

/** Round-trip an origin-form target through WHATWG URL parsing; `/` if it cannot parse. */
function canonicalOriginForm(target: string): string {
  try {
    const url = new URL(target, "http://h");
    return `${url.pathname}${url.search}`;
  } catch {
    return "/";
  }
}

function sendWebResponse(res: Response, out: ServerResponse): void | Promise<void> {
  out.statusCode = res.status;
  // `Headers.forEach` yields each `Set-Cookie` as a separate callback while
  // `ServerResponse.setHeader` overwrites repeated keys — copying naively
  // keeps only the LAST cookie (e.g. dropping the session cookie when
  // `csrf()` also sets its token cookie). Collect them via `getSetCookie()`
  // and set the array once so every cookie reaches the wire.
  let hasSetCookie = false;
  res.headers.forEach((v, k) => {
    if (k === "set-cookie") {
      hasSetCookie = true;
      return;
    }
    out.setHeader(k, v);
  });
  if (hasSetCookie) out.setHeader("set-cookie", res.headers.getSetCookie());
  // Fast-path: response was produced by serializeResult and carries the raw
  // body bytes via the DALOY_RAW_BODY Symbol. Skip arrayBuffer() and the
  // reader-loop microtask churn entirely for buffer-backed responses.
  const raw = (res as any)[DALOY_RAW_BODY] as Uint8Array | null | undefined;
  if (raw !== undefined) {
    if (raw === null) {
      out.end();
    } else {
      out.end(raw);
    }
    return;
  }
  // Fast-path: handler returned a raw stream. Check before `!res.body` —
  // a Node Readable is stashed alongside a null Response body, and the
  // `new Response(null)` constructor also auto-sets `content-length: 0`
  // which we must strip so Node falls back to chunked transfer-encoding.
  const rawStream = (res as any)[DALOY_RAW_STREAM] as
    ReadableStream<Uint8Array> | Readable | undefined;
  if (rawStream !== undefined) {
    if (
      typeof (rawStream as Readable).pipe === "function" &&
      !(rawStream instanceof ReadableStream)
    ) {
      // Node `Readable` from the handler: skip the Web-stream bridge entirely
      // and `.pipe(out)` like Fastify/Koa/Express do.
      out.removeHeader("content-length");
      return new Promise<void>((resolve, reject) => {
        const r = rawStream as Readable;
        const onError = (err: Error) => {
          r.destroy();
          reject(err);
        };
        r.once("error", onError);
        out.once("error", onError);
        out.once("finish", () => resolve());
        out.once("close", () => destroyIfAborted(r, out, resolve));
        r.pipe(out);
      });
    }
    return pumpBody(rawStream as ReadableStream<Uint8Array>, out);
  }
  if (!res.body) {
    out.end();
    return;
  }
  const ct = out.getHeader("content-type");
  const isStream = ct && typeof ct === "string" && ct.startsWith("text/event-stream");
  const rawLength = out.getHeader("content-length");
  const contentLength =
    typeof rawLength === "number"
      ? rawLength
      : typeof rawLength === "string"
        ? Number(rawLength)
        : Number.NaN;
  if (!isStream && Number.isFinite(contentLength) && contentLength <= 64 * 1024) {
    return res.arrayBuffer().then((ab) => {
      out.end(Buffer.from(ab));
    });
  }
  return pumpBody(res.body, out);
}

function pumpBody(body: ReadableStream<Uint8Array>, out: ServerResponse): Promise<void> {
  // Delegate to Node's native pipe: it honors backpressure and avoids the
  // per-chunk microtask overhead of an explicit `await reader.read()` loop.
  return new Promise((resolve, reject) => {
    const readable = Readable.fromWeb(body as never);
    const onError = (err: Error) => {
      readable.destroy();
      reject(err);
    };
    readable.once("error", onError);
    out.once("error", onError);
    out.once("finish", () => resolve());
    out.once("close", () => destroyIfAborted(readable, out, resolve));
    readable.pipe(out);
  });
}

/** True when `rawHeaders` (flat `[name, value, ...]`) repeats a header that must appear once. */
function hasDuplicateSingletonHeader(rawHeaders: readonly string[]): boolean {
  let host = 0;
  let contentLength = 0;
  let transferEncoding = 0;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (name === "host") host++;
    else if (name === "content-length") contentLength++;
    else if (name === "transfer-encoding") transferEncoding++;
  }
  return host > 1 || contentLength > 1 || transferEncoding > 1;
}

/** How long a lingering close keeps discarding a client's unread request bytes before the socket is destroyed. */
const UNREAD_BODY_GRACE_MS = 1_000;

/** How long a peer gets to complete the close handshake before the socket is destroyed. */
const WS_CLOSE_HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * `pipe()` unpipes but never destroys its source when the destination closes
 * early (client hung up). Without this, the source — and, for a
 * `Readable.fromWeb` bridge, the underlying web stream — is never cancelled, so
 * SSE/NDJSON generators, their `finally` blocks and keep-alive timers leak for
 * every dropped connection. Destroying the source cancels the web stream, which
 * runs the stream's `cancel()` (e.g. `iterator.return()` in `sseStream`).
 */
function destroyIfAborted(source: Readable, out: ServerResponse, resolve: () => void): void {
  if (out.writableFinished) return;
  source.unpipe(out);
  source.destroy();
  resolve();
}

// ---------- WebSocket upgrade ----------

async function handleUpgrade(
  app: App,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  trustProxy: boolean
): Promise<void> {
  // A malformed `Host` header (e.g. containing a space or `\`) reaches this
  // point: Node's HTTP parser accepts it and fires `upgrade`. Reject it as
  // the client error it is instead of letting it reach URL parsing.
  const origin = requestOrigin(req, trustProxy);
  if (origin === undefined) {
    writeUpgradeError(socket, 400, "Bad Request");
    return;
  }
  let url: URL;
  try {
    url = new URL(`${origin}${req.url ?? "/"}`);
  } catch {
    writeUpgradeError(socket, 400, "Bad Request");
    return;
  }
  // Same `Host` allowlist the HTTP dispatcher enforces; an upgrade must not
  // reach a route (or pass a same-origin check) for a host the app rejects.
  if (!app.isUpgradeHostAllowed(url.href)) {
    writeUpgradeError(socket, 400, "Invalid Host header");
    return;
  }
  // The HTTP dispatcher refuses duplicated Host / Content-Length /
  // Transfer-Encoding. `req.headers` keeps only the first Host, so count the
  // occurrences in `rawHeaders`: a proxy that routes on the last Host and an
  // app that reads the first would otherwise disagree about the upgrade.
  if (hasDuplicateSingletonHeader(req.rawHeaders)) {
    writeUpgradeError(socket, 400, "Bad Request");
    return;
  }
  // Same spoofed-proxy-header refusal the HTTP dispatcher applies: with no
  // proxy posture declared, a client-supplied X-Forwarded-For must not reach
  // beforeUpgrade or an IP-keyed guard.
  const upgradeHeaders = req.headers;
  if (app.isUpgradeProxyHeaderRefused({ has: (name) => upgradeHeaders[name] !== undefined })) {
    writeUpgradeError(socket, 500, "Internal Server Error");
    return;
  }
  const match = app.webSocketRoutes.find(url.pathname);
  if (!match) {
    writeUpgradeError(socket, 404, "Not Found");
    return;
  }

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
  }
  const result = await validateUpgrade(headers);
  if (!result.ok) {
    writeUpgradeError(socket, result.status, result.reason);
    return;
  }

  // `url.href` is the same parse the route was matched on, so beforeUpgrade
  // and any path-based guard see exactly the path that selected the handler.
  const request = new Request(url.href, {
    method: "GET",
    headers,
  });
  setConnInfo(request, {
    remoteAddress: req.socket.remoteAddress,
    remotePort: req.socket.remotePort,
    tls: (req.socket as { encrypted?: boolean }).encrypted === true,
  });
  const ctx: WebSocketContext = {
    request,
    params: match.params as any,
    query: buildWebSocketQuery(url.searchParams),
    headers: buildWebSocketHeaders(headers),
    state: match.handler.createState() as any,
    protocols: result.protocols,
  };

  const handler = match.handler.handler as WebSocketHandler<any, any, any>;
  const originCheck = checkWebSocketOrigin(request, handler.allowedOrigins);
  if (!originCheck.ok) {
    writeUpgradeError(socket, 403, originCheck.reason);
    return;
  }
  let chosenProtocol = "";
  try {
    const decision = await handler.beforeUpgrade?.(request, ctx);
    if (decision instanceof Response) {
      writeRejection(socket, decision);
      return;
    }
    if (typeof decision === "string")
      chosenProtocol = validateSelectedSubprotocol(decision, result.protocols);
    else if (isRefusedUpgradeDecision(decision)) {
      app.log.error({}, REFUSED_UPGRADE_DECISION_MESSAGE);
      writeUpgradeError(socket, 500, "Internal Server Error");
      return;
    }
  } catch (err) {
    if (err instanceof WebSocketProtocolError) {
      writeUpgradeError(socket, 400, err.message);
      return;
    }
    app.log.error({ err }, "WebSocket beforeUpgrade hook failed");
    writeUpgradeError(socket, 500, "Internal Server Error");
    return;
  }

  // Send the 101 response.
  const responseLines = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${result.acceptKey}`,
  ];
  if (chosenProtocol) responseLines.push(`Sec-WebSocket-Protocol: ${chosenProtocol}`);
  socket.write(responseLines.join("\r\n") + "\r\n\r\n");

  (socket as unknown as { setNoDelay: (b: boolean) => void }).setNoDelay(true);

  const routeOptions = match.handler.options;
  const conn = new NodeWebSocketConnection(socket, handler, chosenProtocol, app, routeOptions);
  (socket as unknown as { setTimeout: (n: number, cb?: () => void) => void }).setTimeout(
    routeOptions.idleTimeout * 1000,
    () => conn.close(WS_CLOSE_CODE.GOING_AWAY, "idle timeout")
  );
  // If the upgrade arrived with extra bytes already in the buffer, feed them first.
  if (head.length > 0) conn._ingest(head);

  socket.on("data", (chunk: Buffer) => conn._ingest(chunk));
  socket.on("close", () => conn._handleSocketClose());
  socket.on("error", (err: Error) => conn._handleSocketError(err));

  try {
    await handler.open?.(conn, ctx);
  } catch (err) {
    app.log.error({ err }, "WebSocket open() handler failed");
    conn._invokeError(err);
    conn.terminate();
  }
}

function writeUpgradeError(socket: Duplex, status: number, reason: string): void {
  const body = `${status} ${reason}`;
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\n` +
      "Connection: close\r\n" +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      "Content-Type: text/plain; charset=utf-8\r\n\r\n" +
      body
  );
}

function writeRejection(socket: Duplex, res: Response): void {
  const lines = [
    `HTTP/1.1 ${res.status} ${res.statusText || "Error"}`,
    "Connection: close",
    "Content-Length: 0",
  ];
  res.headers.forEach((v, k) => lines.push(`${k}: ${v}`));
  socket.end(lines.join("\r\n") + "\r\n\r\n");
}

class NodeWebSocketConnection implements WebSocketConnection {
  readyState: 0 | 1 | 2 | 3 = WS_READY_STATE.OPEN;
  readonly extensions = "";
  binaryType: "arraybuffer" | "nodebuffer" = "nodebuffer";
  data: unknown = undefined;
  private sink: FrameSink;
  private closeHandled = false;
  private gate: WebSocketMessageGate | undefined;

  constructor(
    private socket: Duplex,
    private handler: WebSocketHandler<any, any, any>,
    readonly protocol: string,
    private app: App,
    private options: NormalizedWebSocketOptions
  ) {
    this.sink = new FrameSink({
      requireMask: true,
      maxPayloadLength: options.maxPayloadLength,
      onMessage: (ev) => {
        if (ev.isBinary && this.binaryType === "arraybuffer") {
          const buf = ev.data as Uint8Array;
          const ab =
            buf.buffer instanceof ArrayBuffer
              ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
              : new Uint8Array(buf).buffer;
          this._dispatchMessage(ab, true);
        } else {
          this._dispatchMessage(ev.data, ev.isBinary);
        }
      },
      onPing: (payload) => {
        // Auto-pong per RFC 6455 §5.5.2.
        this._writeFrame(WS_OPCODE.PONG, payload);
      },
      onPong: () => {
        /* application-level latency tracking is out of scope */
      },
      onClose: (code, reason) => {
        if (this.readyState === WS_READY_STATE.OPEN) {
          // Echo close per RFC 6455 §5.5.1 ("SHOULD use the same status code").
          // A peer that closed with an *empty* payload surfaces as the 1005
          // sentinel, which §7.4.1 forbids on the wire — echoing it produced a
          // CLOSE(1005) that a conforming peer (and this framework's own
          // decoder) must reject with 1002. An empty close is answered with an
          // empty close.
          this.readyState = WS_READY_STATE.CLOSING;
          this._writeFrame(
            WS_OPCODE.CLOSE,
            code === WS_CLOSE_CODE.NO_STATUS_RECEIVED
              ? new Uint8Array(0)
              : encodeClosePayload(code, reason)
          );
        }
        this.readyState = WS_READY_STATE.CLOSED;
        this._fireClose(code, reason);
        this.socket.end();
        this._reapAfterClose();
      },
      onProtocolError: (err) => {
        this._invokeError(err);
        this.close(
          err instanceof WebSocketPayloadTooLargeError
            ? WS_CLOSE_CODE.MESSAGE_TOO_BIG
            : WS_CLOSE_CODE.PROTOCOL_ERROR,
          err.message
        );
      },
    });
  }

  get bufferedAmount(): number {
    return (this.socket as { writableLength?: number }).writableLength ?? 0;
  }

  send(data: string | ArrayBufferLike | ArrayBufferView): void {
    if (this.readyState !== WS_READY_STATE.OPEN) return;
    const { opcode, payload } = encodeSendPayload(data as string | ArrayBuffer | ArrayBufferView);
    this._writeFrame(opcode, payload);
  }

  close(code: number = WS_CLOSE_CODE.NORMAL_CLOSURE, reason = ""): void {
    if (this.readyState >= WS_READY_STATE.CLOSING) return;
    this.readyState = WS_READY_STATE.CLOSING;
    this._writeFrame(WS_OPCODE.CLOSE, encodeClosePayload(code, reason));
    this._fireClose(code, reason);
    this.socket.end();
    this._reapAfterClose();
  }

  /**
   * Destroy the socket if the peer has not finished the close handshake
   * shortly after our CLOSE. `socket.end()` only half-closes; without this a
   * peer that never sends FIN keeps the descriptor for as long as it likes.
   */
  private _reapAfterClose(): void {
    const timer = setTimeout(() => {
      this.readyState = WS_READY_STATE.CLOSED;
      this.socket.destroy();
    }, WS_CLOSE_HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    this.socket.once("close", () => clearTimeout(timer));
  }

  ping(data?: string | ArrayBufferLike | ArrayBufferView): void {
    this._controlFrame(WS_OPCODE.PING, data);
  }

  pong(data?: string | ArrayBufferLike | ArrayBufferView): void {
    this._controlFrame(WS_OPCODE.PONG, data);
  }

  terminate(): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this.socket.destroy();
  }

  // --- internals ---

  _ingest(chunk: Buffer): void {
    if (this.readyState === WS_READY_STATE.CLOSED) return;
    try {
      this.sink.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } catch (err) {
      // This runs inside the socket `data` listener: anything that escapes is
      // an uncaught exception that takes the whole process down. Report it
      // and drop this one connection instead.
      this._invokeError(err);
      this.terminate();
    }
  }

  _handleSocketClose(): void {
    this.readyState = WS_READY_STATE.CLOSED;
    this._fireClose(WS_CLOSE_CODE.ABNORMAL_CLOSURE, "");
  }

  _handleSocketError(err: Error): void {
    // A socket error arriving after the connection is already closed — e.g. the
    // peer resets the TCP connection right after the close handshake, or a
    // terminate() raced the OS — is teardown noise. Surfacing it to the
    // handler's error() callback would fire a lifecycle event *after* close(),
    // breaking the "no events after close" contract and risking double cleanup.
    // Swallow it and just make sure the socket is gone.
    if (this.closeHandled || this.readyState === WS_READY_STATE.CLOSED) {
      this.readyState = WS_READY_STATE.CLOSED;
      this.socket.destroy();
      return;
    }
    this._invokeError(err);
    this.readyState = WS_READY_STATE.CLOSED;
    this.socket.destroy();
  }

  private _controlFrame(opcode: number, data?: string | ArrayBufferLike | ArrayBufferView): void {
    if (this.readyState !== WS_READY_STATE.OPEN) return;
    let payload: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
    if (data !== undefined) {
      payload = encodeSendPayload(data as any).payload;
      if (payload.length > WS_MAX_CONTROL_PAYLOAD) {
        throw new WebSocketProtocolError("Control frame payload exceeds 125 bytes");
      }
    }
    this._writeFrame(opcode, payload);
  }

  private _writeFrame(opcode: number, payload: Uint8Array): void {
    const frame = encodeFrame({ opcode, payload });
    const flushed = this.socket.write(
      Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
    );
    if (!flushed) {
      this.socket.once("drain", () =>
        this._invokeHandler("WebSocket drain() handler threw", () => this.handler.drain?.(this))
      );
    }
    if (
      this.options.closeOnBackpressureLimit &&
      this.readyState === WS_READY_STATE.OPEN &&
      this.bufferedAmount > this.options.backpressureLimit
    ) {
      this.close(WS_CLOSE_CODE.MESSAGE_TOO_BIG, "backpressure limit exceeded");
    }
  }

  _invokeError(err: unknown): void {
    this._invokeHandler("WebSocket error() handler threw", () => this.handler.error?.(this, err));
  }

  private _dispatchMessage(data: string | Uint8Array | ArrayBuffer, isBinary: boolean): void {
    // Once a close has started (ours or the peer's) no further message may
    // reach the handler or its validator; only the peer's CLOSE is processed.
    if (this.readyState !== WS_READY_STATE.OPEN) return;
    const schema = this.handler.request?.body;
    if (schema === undefined) {
      void this._invokeMessage(data, isBinary, undefined);
      return;
    }
    this.gate ??= new WebSocketMessageGate(
      schema,
      (result, d, binary) => {
        if (this.readyState !== WS_READY_STATE.OPEN) return;
        if (!result.ok) {
          this.close(result.code, result.reason);
          return;
        }
        void this._invokeMessage(d, binary, result.value);
      },
      {
        maxQueuedMessages: this.options.maxQueuedMessages,
        maxQueuedBytes: this.options.maxQueuedBytes,
      }
    );
    this.gate.push(data, isBinary);
  }

  private async _invokeMessage(
    data: string | Uint8Array | ArrayBuffer,
    isBinary: boolean,
    body: unknown
  ): Promise<void> {
    try {
      await this.handler.message?.(this, data, isBinary, body);
    } catch (err) {
      this.app.log.error({ err }, "WebSocket message() handler failed");
      this._invokeError(err);
    }
  }

  private _fireClose(code: number, reason: string): void {
    if (this.closeHandled) return;
    this.closeHandled = true;
    this._invokeHandler("WebSocket close() handler threw", () =>
      this.handler.close?.(this, code, reason)
    );
  }

  private _invokeHandler(label: string, run: () => void | Promise<void> | undefined): void {
    try {
      const result = run();
      if (result && typeof (result as Promise<void>).then === "function") {
        void (result as Promise<void>).catch((err) => {
          this.app.log.error({ err }, label);
        });
      }
    } catch (err) {
      this.app.log.error({ err }, label);
    }
  }
}
