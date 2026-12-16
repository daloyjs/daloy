/**
 * Adaptive auto-ban (fail2ban-style) middleware. Where {@link "./middleware.js".loginThrottle}
 * only protects credential-entry routes, {@link autoBan} generalizes the idea
 * into a reusable, escalating, decaying ban primitive: when a single client
 * trips too many "suspicious" responses (by default `401` / `403` / `429`) inside
 * a rolling window, it is temporarily banned. Repeat offenders earn
 * exponentially longer bans, and the record decays away once the client goes
 * quiet — so a one-off burst is forgiven while a persistent attacker is shut out
 * for progressively longer.
 *
 * The middleware is dependency-free and runtime-portable. It observes outgoing
 * responses via the {@link "./types.js".Hooks.onSend} hook (so it counts the
 * status produced by *any* later middleware or handler, not just its own) and
 * enforces the ban in {@link "./types.js".Hooks.preBody}. The ban state
 * lives in a pluggable {@link AutoBanStore} — the in-memory default mirrors the
 * `rateLimit()` store and is single-process only; supply a shared (e.g. Redis)
 * implementation for multi-instance deployments.
 *
 * @module
 * @since 0.37.0
 */

import type { BaseContext, Hooks, IdentityGateContext } from "./types.js";
import { ForbiddenError, TooManyRequestsError } from "./errors.js";
import {
  readRemoteAddress,
  resolveForwardedClientIp,
  resolveForwardedTrust,
  stampForwardedTrust,
  resolveTrustedProxyMatchers,
} from "./conn-info.js";
import { ipRateLimitIdentity, resolveIpv6Subnet, type IpMatcher } from "./ip-match.js";

/**
 * One client's auto-ban bookkeeping. A record tracks the current strike count
 * inside the rolling strike window, when that window expires, the timestamp the
 * client is banned until (`0` when not banned), and how many bans the client
 * has accumulated while the record has stayed alive (drives escalation).
 *
 * @since 0.37.0
 */
export interface AutoBanRecord {
  /** Suspicious responses seen inside the current strike window. */
  strikes: number;
  /** Epoch ms at which the current strike window resets (strikes decay to 0). */
  strikeExpiresMs: number;
  /** Epoch ms the client is banned until; `0` when the client is not banned. */
  bannedUntilMs: number;
  /** Total bans issued while this record stayed alive; drives escalation. */
  banCount: number;
}

/**
 * Pluggable backend for {@link autoBan}, mirroring the `rateLimit()` store
 * contract. Implementations persist one {@link AutoBanRecord} per key and must
 * treat an entry whose `ttlMs` has elapsed as absent (so bans and escalation
 * decay automatically). The built-in default is in-memory and single-process;
 * back it with Redis (or another shared store) for multi-instance deployments.
 *
 * @since 0.37.0
 */
export interface AutoBanStore {
  /** Resolve the current record for `key`, or `undefined` when none/expired. */
  get(key: string): Promise<AutoBanRecord | undefined>;
  /**
   * Persist `record` for `key`, expiring it after `ttlMs`. Implementations
   * should set the backing TTL so an idle key is reclaimed automatically.
   */
  set(key: string, record: AutoBanRecord, ttlMs: number): Promise<void>;
  /** Forget `key` entirely (e.g. an operator manually lifting a ban). */
  delete(key: string): Promise<void>;
  /**
   * Optional **atomic** strike: read the record for `key`, apply one strike
   * under `policy` (see {@link applyAutoBanStrike}), persist the result with the
   * matching TTL, and return the outcome — all as one indivisible operation.
   *
   * Security: without this method {@link autoBan} falls back to `get` then
   * `set`, which it serialises per key inside one process but cannot make atomic
   * across instances sharing a networked store, so concurrent failures on
   * different replicas can overwrite each other's strikes (a brute-forcer gets
   * roughly `maxStrikes × replicas` guesses). Implement it (e.g. a Redis Lua
   * script — see `redisAutoBanStore` in `@daloyjs/core/rate-limit-redis`) for
   * any store shared between processes.
   *
   * @param key - Store key (group prefix + client identity).
   * @param policy - Strike/ban parameters of the calling `autoBan()`.
   * @param nowMs - Current epoch ms, as seen by the caller.
   * @returns The strike outcome.
   * @since 1.3.7
   */
  strike?(key: string, policy: AutoBanStrikePolicy, nowMs: number): Promise<AutoBanStrikeResult>;
}

/**
 * Strike/ban parameters handed to {@link AutoBanStore.strike}. Mirrors the
 * resolved {@link AutoBanOptions} of the calling `autoBan()`.
 *
 * @since 1.3.7
 */
export interface AutoBanStrikePolicy {
  /** Rolling strike window in ms. */
  readonly windowMs: number;
  /** Strikes inside the window that trigger a ban. */
  readonly maxStrikes: number;
  /** Base ban duration in ms. */
  readonly banMs: number;
  /** Cap on an escalated ban duration in ms. */
  readonly maxBanMs: number;
  /** Whether repeat bans double in length. */
  readonly escalate: boolean;
}

/**
 * Outcome of one strike, returned by {@link AutoBanStore.strike} and
 * {@link applyAutoBanStrike}.
 *
 * @since 1.3.7
 */
export interface AutoBanStrikeResult {
  /** Strike count including this strike (before a ban resets it to 0). */
  strikes: number;
  /** Whether this strike issued a ban. */
  banned: boolean;
  /** Ban count after this strike. */
  banCount: number;
  /** Duration of the ban this strike issued; `0` when `banned` is `false`. */
  banDurationMs: number;
  /** Epoch ms the client is banned until (`0` when never banned). */
  bannedUntilMs: number;
}

/**
 * Pure strike arithmetic shared by every {@link AutoBanStore}: apply one strike
 * to `record` (or to a fresh record) at `nowMs` under `policy`.
 *
 * Custom stores implementing {@link AutoBanStore.strike} in-process can call
 * this inside their critical section; networked stores should port it to their
 * server-side atomic primitive (e.g. Lua).
 *
 * @param record - The current record, or `undefined` when none/expired.
 * @param policy - Strike/ban parameters.
 * @param nowMs - Current epoch ms.
 * @returns The record to persist, its TTL in ms, and the strike outcome.
 * @since 1.3.7
 */
export function applyAutoBanStrike(
  record: AutoBanRecord | undefined,
  policy: AutoBanStrikePolicy,
  nowMs: number
): { record: AutoBanRecord; ttlMs: number; result: AutoBanStrikeResult } {
  const windowActive = record !== undefined && record.strikeExpiresMs > nowMs;
  const strikes = (windowActive ? record.strikes : 0) + 1;
  let banCount = record?.banCount ?? 0;
  let bannedUntilMs = record?.bannedUntilMs ?? 0;
  const strikeExpiresMs = nowMs + policy.windowMs;
  let banned = false;
  let banDurationMs = 0;
  if (strikes >= policy.maxStrikes) {
    banCount += 1;
    banDurationMs = policy.escalate
      ? Math.min(policy.maxBanMs, policy.banMs * 2 ** (banCount - 1))
      : policy.banMs;
    bannedUntilMs = nowMs + banDurationMs;
    banned = true;
  }
  return {
    record: { strikes: banned ? 0 : strikes, strikeExpiresMs, bannedUntilMs, banCount },
    ttlMs: Math.max(strikeExpiresMs, bannedUntilMs) - nowMs,
    result: { strikes, banned, banCount, banDurationMs, bannedUntilMs },
  };
}

/**
 * Emitted via {@link AutoBanOptions.onBan} when a client crosses the strike
 * threshold and a (possibly escalated) ban is issued. Useful for alerting,
 * structured audit logging, or feeding an external denylist.
 *
 * @since 0.37.0
 */
export interface AutoBanEvent {
  /** The store key the ban applies to (group prefix + client identity). */
  key: string;
  /** How many times this client has been banned while its record stayed alive. */
  banCount: number;
  /** The duration of this ban in milliseconds. */
  banDurationMs: number;
  /** Epoch ms the client is banned until. */
  bannedUntilMs: number;
}

/**
 * Emitted via {@link AutoBanOptions.onStrike} every time a suspicious response
 * is attributed to a client (before any resulting ban). Lets callers observe
 * pressure building without waiting for the ban itself.
 *
 * @since 0.37.0
 */
export interface AutoBanStrikeEvent {
  /** The store key the strike applies to. */
  key: string;
  /** The strike count after recording this strike, inside the current window. */
  strikes: number;
  /** The response status that triggered the strike. */
  status: number;
}

/**
 * Configuration for {@link autoBan}. Every field is optional except that the
 * middleware must be able to identify clients: supply a {@link keyGenerator},
 * {@link trustedHops}, {@link trustedProxies}, or set {@link trustProxyHeaders}
 * (otherwise construction throws, to avoid accidentally banning every client
 * through a shared `"global"` bucket).
 *
 * @since 0.37.0
 */
export interface AutoBanOptions {
  /** Rolling strike window in ms; strikes older than this decay. Default: 10 minutes. */
  windowMs?: number;
  /** Suspicious responses inside `windowMs` that trigger a ban. Default: 5. */
  maxStrikes?: number;
  /** Base ban duration in ms (first offence). Default: 15 minutes. */
  banMs?: number;
  /** Hard cap on an escalated ban duration in ms. Default: 24 hours. */
  maxBanMs?: number;
  /**
   * Double the ban duration on each repeat ban while the record stays alive
   * (`banMs`, `2×banMs`, `4×banMs`, … capped at `maxBanMs`). Default: `true`.
   * When `false`, every ban lasts exactly `banMs`.
   */
  escalate?: boolean;
  /**
   * Response status codes treated as suspicious. Default: `[401, 403, 429]`.
   * Add `400` / `422` to also count request-validation failures, but be aware
   * those can include honest client mistakes.
   */
  watchStatuses?: readonly number[];
  /**
   * Status used for the ban rejection: `429` (default, carries `Retry-After`)
   * or `403`. `403` surfaces {@link AutoBanOptions.message}.
   */
  banStatus?: 403 | 429;
  /**
   * Derive the client identity from `ctx`, or `undefined` to skip the request
   * (fail-open — never banned, never counted). Defaults to the proxy-header
   * resolver when {@link trustProxyHeaders} is set.
   *
   * Called first in `preBody`, where the gate is immune to mount order (see
   * {@link IdentityGateContext}). If it returns `undefined` there, it is called
   * again in `beforeHandle` — by then `session()` and other `beforeHandle` layers
   * have populated `ctx.state`, so a generator keyed on a resolved session works
   * rather than silently disabling the ban. Requests enforced by that second
   * attempt are order-sensitive again, because `beforeHandle` is the phase a
   * `responseCache()` hit short-circuits; key off headers, params or query where
   * you can and the `preBody` pass handles it. Returning `undefined` from *both*
   * still skips the request.
   *
   * `ctx.body` is not available in either phase — `preBody` runs before parsing,
   * and the type reflects that. Derive the key from the request line, headers, or
   * state instead.
   */
  keyGenerator?: (ctx: IdentityGateContext) => string | undefined;
  /**
   * Read `X-Forwarded-For` / `X-Real-IP` in the default key generator. Off by
   * default because those headers are client-spoofable unless every request
   * reaches the app through a proxy chain you control.
   *
   * When enabled, the key is the **rightmost** `X-Forwarded-For` entry — the
   * one your immediate proxy appended — never the attacker-influenceable
   * leftmost one. Behind more than one proxy hop, set {@link trustedHops}
   * instead so the key comes from the slot your outermost trusted proxy wrote.
   */
  trustProxyHeaders?: boolean;
  /**
   * Declare exactly how many proxy hops sit between Daloy and the public
   * internet. Implies proxy-header trust (no need to also set
   * {@link trustProxyHeaders}) and reads the client IP that many entries from
   * the right of `X-Forwarded-For` via
   * {@link "./conn-info.js".resolveForwardedClientIp}, so spoofed entries an
   * attacker prepends on the left are ignored — they can neither evade strike
   * accumulation nor frame a victim IP for banning. Must be an integer in
   * [1, 64]; validated at construction.
   */
  trustedHops?: number;
  /**
   * Declare WHICH proxies are yours: an IP/CIDR allowlist (e.g.
   * `["10.0.0.0/8", "203.0.113.10"]`) for the immediate peer's address.
   * Forwarded headers are honoured only when the TCP socket actually talking
   * to the adapter matches the list — the one property a remote client
   * cannot spoof. A direct-to-origin attacker then falls back to the
   * unspoofable peer identity, so a spoofed `X-Forwarded-For` can neither
   * frame a victim IP for banning nor rotate away strike accumulation.
   * Implies proxy-header trust at one hop unless {@link trustedHops} says
   * otherwise; validated and compiled at construction. On peer-less edge
   * platforms verification fails closed (forwarded identity ignored).
   */
  trustedProxies?: readonly string[];
  /**
   * What to do when the default key generator cannot resolve a forwarded
   * identity — the request carried no `X-Forwarded-For`, or a chain shorter than
   * {@link trustedHops} declares.
   *
   * - `"peer"` (default) — fall back to the immediate TCP peer address, in its
   *   own `peer:` keyspace. The peer cannot be spoofed, and a request that
   *   skipped the declared proxy chain came *from* that peer, so strikes are
   *   attributed to the real origin of the traffic.
   * - `"skip"` — never count and never ban such a request.
   *
   * `"peer"` is the default because `"skip"` is a silent bypass: an attacker who
   * can reach the origin directly gets unlimited strikes simply by omitting a
   * header. Choose `"skip"` only when unresolved requests are known-benign and
   * arrive from a shared address — for instance a load balancer that does not
   * always set `X-Forwarded-For`, where every such request would otherwise share
   * the balancer's single `peer:` bucket and a few `401`s could ban the lot.
   * Prefer fixing the proxy configuration over choosing `"skip"`.
   *
   * Ignored when {@link keyGenerator} is supplied — a custom generator owns its
   * own unresolved-identity posture, and returning `undefined` from it still
   * means skip.
   *
   * @since 1.0.0-rc.8
   */
  onUnresolvedIdentity?: "peer" | "skip";
  /**
   * IPv6 prefix length the default key generator groups addresses into
   * (default `64`, the block a single subscriber is normally assigned), so
   * rotating across addresses inside one prefix keeps accumulating strikes
   * instead of minting a fresh record per address. Applied to both the
   * forwarded identity and the peer fallback. Ignored when
   * {@link AutoBanOptions.keyGenerator} is supplied.
   *
   * @since 1.23.0
   */
  ipv6Subnet?: number;
  /** Pluggable ban store. Default: a shared in-memory store keyed by `groupId`. */
  store?: AutoBanStore;
  /**
   * Share one ban store across every `autoBan()` mounted with the same
   * `groupId`, so a client banned on one route group is banned on all of them.
   * Default: `"auto-ban"`. Only meaningful for the in-memory default store.
   */
  groupId?: string;
  /** Send `Retry-After` on a `429` ban rejection. Default: `true`. */
  retryAfter?: boolean;
  /** Message for the `403` ban variant. Default: `"Temporarily banned"`. */
  message?: string;
  /** Called when a ban is issued (alerting / audit / external denylist). */
  onBan?: (event: AutoBanEvent) => void;
  /** Called for every recorded strike, before any resulting ban. */
  onStrike?: (event: AutoBanStrikeEvent) => void;
  /**
   * Called when the store throws while recording a strike (e.g. a Redis
   * outage). The strike is skipped and the response is delivered unchanged, so
   * a store outage never turns into a `500` (or starves later `onSend` hooks
   * such as `concurrencyLimit()`'s slot release). Default: a one-line
   * `console.warn`. Ban *enforcement* in `preBody` still fails closed on a store
   * error.
   *
   * @since 1.3.7
   */
  onStoreError?: (error: unknown, key: string) => void;
}

const DEFAULT_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_STRIKES = 5;
const DEFAULT_BAN_MS = 15 * 60_000;
const DEFAULT_MAX_BAN_MS = 24 * 60 * 60_000;
const DEFAULT_WATCH_STATUSES: readonly number[] = [401, 403, 429];
const DEFAULT_GROUP_ID = "auto-ban";

const STATE_KEY = "__autoBanKey";
const STATE_REJECTED = "__autoBanRejected";

/**
 * Process-wide registry of shared in-memory stores keyed by `groupId`, so two
 * `autoBan({ groupId })` mounts cooperate on one ban map.
 *
 * @internal
 */
const SHARED_AUTO_BAN_STORES = new Map<string, MemoryAutoBanStore>();

/**
 * Test-only helper that clears the process-wide shared auto-ban stores. Not part
 * of the documented public API.
 *
 * @internal
 */
export function _resetAutoBanStoresForTests(): void {
  SHARED_AUTO_BAN_STORES.clear();
}

/**
 * Default in-memory {@link AutoBanStore}. Single-process only; entries are
 * reclaimed lazily on access and opportunistically when the map grows large, so
 * an idle attacker's record decays without an explicit timer.
 *
 * @since 0.37.0
 */
export class MemoryAutoBanStore implements AutoBanStore {
  private map = new Map<string, { record: AutoBanRecord; expiresMs: number }>();
  /** Size at which expired entries are next swept; doubles so the sweep is amortised O(1). */
  private sweepAt = 10_000;

  /** Drop expired entries once the map has outgrown the last sweep. */
  private sweep(nowMs: number): void {
    if (this.map.size <= this.sweepAt) return;
    for (const [k, v] of this.map) if (v.expiresMs <= nowMs) this.map.delete(k);
    this.sweepAt = Math.max(10_000, this.map.size * 2);
  }

  /** {@inheritDoc AutoBanStore.get} */
  async get(key: string): Promise<AutoBanRecord | undefined> {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (entry.expiresMs <= Date.now()) {
      this.map.delete(key);
      return undefined;
    }
    return entry.record;
  }

  /** {@inheritDoc AutoBanStore.set} */
  async set(key: string, record: AutoBanRecord, ttlMs: number): Promise<void> {
    const now = Date.now();
    this.map.set(key, { record, expiresMs: now + ttlMs });
    this.sweep(now);
  }

  /** {@inheritDoc AutoBanStore.delete} */
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  /**
   * {@inheritDoc AutoBanStore.strike}
   *
   * Atomic by construction: the read-modify-write runs synchronously, with no
   * `await` between the read and the write.
   */
  async strike(
    key: string,
    policy: AutoBanStrikePolicy,
    nowMs: number
  ): Promise<AutoBanStrikeResult> {
    const entry = this.map.get(key);
    const current = entry && entry.expiresMs > nowMs ? entry.record : undefined;
    const next = applyAutoBanStrike(current, policy, nowMs);
    this.map.set(key, { record: next.record, expiresMs: nowMs + next.ttlMs });
    this.sweep(nowMs);
    return next.result;
  }
}

/** Once-per-process latch for the "custom store lacks strike()" warning. */
let warnedNonAtomicStore = false;

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`autoBan(): ${name} must be a positive integer.`);
  }
}

/**
 * @internal Default identity resolver: the client IP at the declared number of
 * trusted proxy hops from the right of `X-Forwarded-For` (falling back to
 * `X-Real-IP`). Reading the right side keeps the key spoof-resistant — see
 * {@link resolveForwardedClientIp}.
 *
 * When the forwarded chain cannot satisfy the declaration,
 * {@link resolveForwardedClientIp} returns `undefined` — correct for *identity*,
 * because such a request never traversed the declared topology. For *abuse
 * accounting* that answer used to mean "skip", which handed an attacker unlimited
 * strikes for free: reach the origin directly, past the CDN that appends the
 * header, and every failed credential attempt went uncounted.
 *
 * So the fallback is the immediate TCP peer, prefixed to keep it in its own
 * keyspace. The peer address cannot be spoofed — it is the socket actually
 * talking to the adapter — and in exactly the direct-to-origin case that
 * produced the bypass, the peer *is* the attacker, so accounting becomes precise
 * rather than absent. Set `onUnresolvedIdentity: "skip"` to restore the previous
 * behaviour; see {@link AutoBanOptions.onUnresolvedIdentity} for when that is
 * the right call.
 */
function forwardedKey(
  hops: number,
  peerFallback: boolean,
  trustedPeers?: readonly IpMatcher[],
  ipv6Subnet = 64
) {
  return (ctx: BaseContext<any, any>): string | undefined => {
    const forwarded = resolveForwardedClientIp(ctx.request, hops, trustedPeers);
    // Canonicalize through the same identity rateLimit() uses: textual
    // variants (`::ffff:a.b.c.d`, compressed forms) collapse onto one key
    // and IPv6 addresses group per `ipv6Subnet`, so rotating inside a /64
    // cannot launder strike accounting into unlimited fresh identities.
    if (forwarded !== undefined) return ipRateLimitIdentity(forwarded, ipv6Subnet);
    if (!peerFallback) return undefined;
    const peer = readRemoteAddress(ctx);
    return peer === undefined ? undefined : `peer:${ipRateLimitIdentity(peer, ipv6Subnet)}`;
  };
}

/**
 * Adaptive, escalating, decaying auto-ban middleware (fail2ban-style). Counts
 * suspicious outgoing responses per client and temporarily bans repeat
 * offenders; bans grow exponentially for persistent abuse and decay once the
 * client goes quiet.
 *
 * Identity attribution is mandatory: pass {@link AutoBanOptions.keyGenerator},
 * {@link AutoBanOptions.trustedHops}, {@link AutoBanOptions.trustedProxies}, or
 * set {@link AutoBanOptions.trustProxyHeaders}, otherwise construction throws so
 * a misconfiguration can never collapse every caller into one shared bucket and
 * ban the whole world at once. When the default generator cannot resolve a
 * forwarded identity — no `X-Forwarded-For`, or a chain shorter than
 * {@link AutoBanOptions.trustedHops} declares — strikes are attributed to the
 * unspoofable TCP peer instead of being discarded; see
 * {@link AutoBanOptions.onUnresolvedIdentity}. A custom `keyGenerator` that
 * returns `undefined` still skips the request.
 *
 * @example
 * ```ts
 * import { autoBan } from "@daloyjs/core";
 *
 * // Five 401/403/429s within 10 min → 15 min ban, doubling for repeat offenders.
 * app.use(autoBan({ trustProxyHeaders: true }));
 * ```
 *
 * @param opts - Auto-ban configuration.
 * @returns A {@link Hooks} bundle ready for `app.use(...)`.
 * @throws Error when none of `keyGenerator`, `trustedHops`, `trustedProxies`, or
 *   `trustProxyHeaders` is provided, or when a numeric option is out of range.
 * @since 0.37.0
 */
export function autoBan(opts: AutoBanOptions = {}): Hooks {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const maxStrikes = opts.maxStrikes ?? DEFAULT_MAX_STRIKES;
  const banMs = opts.banMs ?? DEFAULT_BAN_MS;
  const maxBanMs = opts.maxBanMs ?? DEFAULT_MAX_BAN_MS;
  assertPositiveInteger("windowMs", windowMs);
  assertPositiveInteger("maxStrikes", maxStrikes);
  assertPositiveInteger("banMs", banMs);
  assertPositiveInteger("maxBanMs", maxBanMs);
  if (maxBanMs < banMs) {
    throw new Error("autoBan(): maxBanMs must be >= banMs.");
  }

  const escalate = opts.escalate ?? true;
  const banStatus = opts.banStatus ?? 429;
  if (banStatus !== 403 && banStatus !== 429) {
    throw new Error("autoBan(): banStatus must be 403 or 429.");
  }
  const retryAfter = opts.retryAfter !== false;
  const message = opts.message ?? "Temporarily banned";

  const watchStatuses = opts.watchStatuses ?? DEFAULT_WATCH_STATUSES;
  if (watchStatuses.length === 0) {
    throw new Error("autoBan(): watchStatuses must list at least one status code.");
  }
  for (const status of watchStatuses) {
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new Error("autoBan(): watchStatuses must be integer HTTP status codes (100-599).");
    }
  }
  const watch = new Set<number>(watchStatuses);

  const hops = resolveForwardedTrust("autoBan()", opts);
  const proxyMatchers = resolveTrustedProxyMatchers("autoBan()", opts);
  const ipv6Subnet = resolveIpv6Subnet("autoBan()", opts.ipv6Subnet);
  const onUnresolved = opts.onUnresolvedIdentity ?? "peer";
  if (onUnresolved !== "peer" && onUnresolved !== "skip") {
    throw new Error(
      `autoBan(): onUnresolvedIdentity must be "peer" or "skip"; got ${String(onUnresolved)}.`
    );
  }
  let keyOf: (ctx: BaseContext<any, any>) => string | undefined;
  if (opts.keyGenerator) {
    keyOf = opts.keyGenerator;
  } else if (hops !== undefined) {
    keyOf = forwardedKey(hops, onUnresolved === "peer", proxyMatchers, ipv6Subnet);
  } else {
    throw new Error(
      "autoBan(): provide keyGenerator, trustedHops, trustedProxies, or set trustProxyHeaders so clients can be identified; " +
        "otherwise every caller shares one bucket and a single offender would ban everyone."
    );
  }

  const groupId = opts.groupId ?? DEFAULT_GROUP_ID;
  let store: AutoBanStore;
  if (opts.store) {
    store = opts.store;
    if (typeof store.strike !== "function" && !warnedNonAtomicStore) {
      warnedNonAtomicStore = true;
      globalThis.console?.warn?.(
        "autoBan(): the custom store has no atomic strike() method; strike counting is " +
          "serialised per key within this process but is best-effort across instances " +
          "sharing the store. Implement AutoBanStore.strike (see redisAutoBanStore)."
      );
    }
  } else {
    let shared = SHARED_AUTO_BAN_STORES.get(groupId);
    if (!shared) {
      shared = new MemoryAutoBanStore();
      SHARED_AUTO_BAN_STORES.set(groupId, shared);
    }
    store = shared;
  }
  const prefix = `${groupId}:`;
  const policy: AutoBanStrikePolicy = Object.freeze({
    windowMs,
    maxStrikes,
    banMs,
    maxBanMs,
    escalate,
  });
  const atomicStrike = typeof store.strike === "function";
  const reportStoreError =
    opts.onStoreError ??
    ((err: unknown, key: string): void => {
      globalThis.console?.warn?.(
        `autoBan(): store error while recording a strike for ${JSON.stringify(key)}; strike skipped.`,
        err
      );
    });

  // Fallback for stores without `strike()`: serialise get→set per key inside
  // this process so concurrent failures cannot overwrite each other's strikes.
  // Entries live only while a strike is in flight, so the map stays bounded.
  const strikeChains = new Map<string, Promise<unknown>>();
  const strikeSerialised = async (key: string): Promise<AutoBanStrikeResult> => {
    const run = async (): Promise<AutoBanStrikeResult> => {
      const now = Date.now();
      const next = applyAutoBanStrike(await store.get(key), policy, now);
      await store.set(key, next.record, next.ttlMs);
      return next.result;
    };
    const prev = strikeChains.get(key);
    const current = prev ? prev.then(run, run) : run();
    const settled = current.then(
      () => undefined,
      () => undefined
    );
    strikeChains.set(key, settled);
    try {
      return await current;
    } finally {
      if (strikeChains.get(key) === settled) strikeChains.delete(key);
    }
  };

  /**
   * Resolve the identity, stash the key for `onSend`, and reject an active ban.
   *
   * Shared by the `preBody` gate and the `beforeHandle` fallback below so both
   * phases enforce identically. Returns `true` once an identity was found, so
   * the fallback knows whether `preBody` already handled the request.
   */
  const enforce = async (ctx: BaseContext<any, any>): Promise<boolean> => {
    const identity = keyOf(ctx);
    if (identity === undefined) return false;
    const key = `${prefix}${identity}`;
    const state = ctx.state as Record<string, unknown>;
    state[STATE_KEY] = key;
    const record = await store.get(key);
    const now = Date.now();
    if (record && record.bannedUntilMs > now) {
      state[STATE_REJECTED] = true;
      if (banStatus === 403) throw new ForbiddenError(message);
      const retry = Math.ceil((record.bannedUntilMs - now) / 1000);
      throw new TooManyRequestsError(retryAfter ? retry : undefined);
    }
    return true;
  };

  const hooks: Hooks = {
    // `preBody`, not `beforeHandle`: the ban check must not be preemptable by an
    // earlier `beforeHandle` middleware that short-circuits — a
    // `responseCache()` HIT mounted above it would serve a banned client the
    // cached body, so the ban would only ever apply to uncached routes.
    // `preBody` always runs before any `beforeHandle`. Strike accounting stays in
    // `onSend`, which observes the final status either way.
    async preBody(ctx) {
      await enforce(ctx);
      return undefined;
    },

    async onSend(res, ctx) {
      if (!ctx) return undefined;
      const state = ctx.state as Record<string, unknown>;
      // Never count the ban rejection we just produced — that would let an
      // active ban perpetually re-arm itself.
      if (state[STATE_REJECTED] === true) return undefined;
      const key = state[STATE_KEY] as string | undefined;
      if (key === undefined) return undefined;
      if (!watch.has(res.status)) return undefined;

      let outcome: AutoBanStrikeResult;
      try {
        outcome = atomicStrike
          ? await store.strike!(key, policy, Date.now())
          : await strikeSerialised(key);
      } catch (err) {
        // A store outage must not become a 500 (nor skip later onSend hooks such
        // as concurrencyLimit's slot release): report it and skip the strike.
        reportStoreError(err, key);
        return undefined;
      }

      opts.onStrike?.({ key, strikes: outcome.strikes, status: res.status });
      if (outcome.banned) {
        opts.onBan?.({
          key,
          banCount: outcome.banCount,
          banDurationMs: outcome.banDurationMs,
          bannedUntilMs: outcome.bannedUntilMs,
        });
      }
      return undefined;
    },
  };

  // A custom `keyGenerator` may legitimately be unable to answer in `preBody` —
  // typically because it reads state a `beforeHandle` layer resolves, such as
  // `session()`. Without a second attempt that request gets no identity, so
  // `onSend` finds no key and records no strike: the ban silently never arms.
  // That is a worse failure than the ordering hazard the phase move closed, so
  // retry in `beforeHandle` when, and only when, `preBody` came up empty.
  //
  // The default forwarded resolver never needs this — `onUnresolvedIdentity`
  // already falls back to the TCP peer — so the hook is registered only for a
  // custom generator and the common path pays nothing.
  //
  // Residual, deliberately accepted: a request enforced by this fallback IS
  // order-sensitive again, because `beforeHandle` is the phase a
  // `responseCache()` hit short-circuits. It applies solely to requests whose
  // identity could not be resolved earlier, and enforcing late beats not
  // enforcing at all. Resolve identity from headers/params/query where you can
  // and `preBody` handles it, immune to mount order.
  if (opts.keyGenerator) {
    hooks.beforeHandle = async (ctx) => {
      const state = ctx.state as Record<string, unknown>;
      if (state[STATE_KEY] !== undefined) return undefined; // preBody had it
      await enforce(ctx);
      return undefined;
    };
  }

  return stampForwardedTrust(hooks, "autoBan()", opts);
}
