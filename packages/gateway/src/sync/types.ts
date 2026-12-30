import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { ConnectorServiceId } from "../connectors/connector-catalog.ts";
import type { ResolvedRunCredentials } from "../extensions/extension-credentials.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { UnreadableVaultLedger } from "../vault/unreadable-ledger.ts";
import type { ProviderRateLimiter } from "./rate-limiter.ts";
import type { SyncProgress } from "./run-progress.ts";
import type { SyncCapabilities } from "./sync-capabilities.ts";

/**
 * What the GATEWAY holds: a sync context plus the raw handles needed to BUILD capabilities.
 *
 * Only `platform/assemble.ts` and `sync/scheduler.ts` see this. Connectors see `SyncContext`, which
 * has no handles at all — that asymmetry is the narrowing: the gateway can mint a capability, a
 * connector can only use one.
 */
export interface SyncRuntimeContext extends SyncContext {
  vault: NimbusVault;
  db: Database;
  /**
   * Index id -> the credentials an approved extension's run grant carries, for the scheduler's
   * configured-ness gate. Supplied by assemble.ts unconditionally; it answers `undefined` for any
   * id no readable grant carries, so it changes no built-in connector's answer. Optional only so
   * tests and other constructors may omit it.
   */
  extensionCredentialsFor?: (serviceId: string) => ResolvedRunCredentials | undefined;
  /** Phase 8 S5a-2: the config dir the scheduler hands to each run's capabilities (the spend read's `[cost]`). */
  configDir?: string;
  /** macOS Vault recovery: the run's unreadable-key ledger (the scheduler's configured-ness gate). */
  vaultLedger?: UnreadableVaultLedger;
}

export interface SyncContext<S extends ConnectorServiceId = ConnectorServiceId>
  extends SyncCapabilities<S> {
  logger: Logger;
  rateLimiter: ProviderRateLimiter;
  scheduleItemEmbedding?: (itemId: string) => void;
  /**
   * Records an address as the owner's own (the customer-data guard's own-domain set). Bound by
   * `buildServiceContext`; true when the address was new. Absent in contexts that do not index.
   */
  recordOwnAddress?: (address: string, source: string) => boolean;
  // Wave 7b:
  /** The sandbox ROOT (`PlatformPaths.sandboxDir`). Despite the name, not a cwd: `wrapServerSpec` derives each spawn's own leaf under it. */
  sandboxCwd: string;
  /** Per-connector credential selection from [connectors.<name>]; defaults to personal. */
  credentialFor: (service: string) => { credential: "personal" | "team"; teamEntry?: string };
  /** Gate-routed localOperator team list drain (I19). Returns raw items or throws an actionable error. */
  runTeamList: (req: { entry: string; service: string; listToolId: string }) => Promise<unknown[]>;
  /**
   * Resolves an indexed item to its nimbus service id using the
   * [metrics.dora.<id>] / [ci.service.<id>] bindings. Optional: when absent
   * the graph populator falls back to `metadata.service`, so connectors and
   * tests that predate this compile and behave unchanged.
   *
   * F1: the return shape mirrors `metrics/service-identity.ts`'s
   * `ServiceIdentityResolution` / `graph/graph-populator.ts`'s
   * `ResolveServiceIdResult` — declared structurally here too rather than
   * imported, keeping this module dependency-light. `excluded` (a config
   * claimed the item but the I-1/F2 deploy-environment gate rejected it)
   * must bind nothing; only `unknown` (nothing claims the item) falls back
   * to `metadata.service`.
   */
  resolveServiceId?: (item: {
    readonly service: string;
    readonly type: string;
    readonly metadata: Record<string, unknown>;
  }) =>
    | { readonly kind: "bound"; readonly serviceId: string }
    | { readonly kind: "excluded" }
    | { readonly kind: "unknown" };
  /**
   * The connector's persisted index depth, resolved per sync run by the
   * scheduler. Enforced centrally in `upsertIndexedItemForSync` — connectors
   * do not read this and must not be trusted to honour it individually.
   */
  depth: "metadata_only" | "summary" | "full";
  /**
   * One-shot cold-start floor (epoch ms) for a history backfill, set by the
   * scheduler for a single run when the owner asked for one via
   * `nimbus index rebody --since <days>`.
   *
   * OPT-IN per connector: a connector that does not read it is unaffected, and
   * connectors that opt in say so in their own doc comments. Absent — the
   * normal case — every connector keeps its own `initialSyncDepthDays`.
   * It overrides only the COLD-START floor; an established cursor always wins,
   * since it is more recent by construction.
   */
  historyFloorMs?: number;
  /**
   * Set by the scheduler on a run that answers an owner's `forceSync` (`nimbus connector sync`,
   * the `connector.sync` IPC method behind an editor's or the dashboard's Sync now). Work a
   * connector gates on its own interval and that the owner asking for a sync expects to see —
   * the "my work" snapshots, forge review passes, on-call shifts and alerts (`snapshotDue`'s
   * `forced`) — runs on this run
   * instead of waiting the interval out; the shared rate budget still bounds it. Absent on
   * scheduled and continuation runs.
   */
  forced?: boolean;
}

/**
 * Bounds the single outbound request each connector's `fetchOne` makes (github/gitlab/bitbucket/
 * jenkins/jira today). Without this, an incomplete or stalled upstream response keeps
 * `POST /v1/items/fetch` and the `items.fetch` IPC method — both await `fetchOne` end to end —
 * pending indefinitely.
 *
 * `sync/targeted-fetch.ts` already bounds its rate-limit acquire at `ACQUIRE_TIMEOUT_MS` (5s), so
 * this is the SECOND half of the route's total worst-case latency: `ACQUIRE_TIMEOUT_MS +
 * FETCH_ONE_TIMEOUT_MS` ≈ 15s — seconds, not minutes, and comfortably under typical reverse-proxy
 * and client patience (30–60s+). Passed as `signal: AbortSignal.timeout(FETCH_ONE_TIMEOUT_MS)` to
 * the connector's outbound `fetch` call; on abort the connector's existing catch already maps the
 * failure to `{ status: "not_found", reason: "unreachable" }` (see `Syncable.fetchOne`'s doc below) — the caller may
 * retry, and the periodic sync picks the item up regardless, so a timeout is a genuine miss, never
 * a hang.
 *
 * MUST NOT be threaded into a helper the PERIODIC sync also calls without an opt-in — a scheduled
 * sync is paginated and legitimately runs far longer than one item fetch; a caller-facing timeout
 * on a shared helper would abort real syncs. Where a connector's `fetchOne` reaches the network
 * through a helper the periodic sync also uses (jenkins' `jenkinsGetJson`), the signal is an
 * OPTIONAL parameter only `fetchOne`'s own call site supplies.
 */
export const FETCH_ONE_TIMEOUT_MS = 10_000;

/**
 * Why a targeted single-item fetch missed.
 *
 * A fixed enum derived from an HTTP status code and nothing else — never
 * provider text, a URL, or an exception message, any of which can carry a
 * credential or a Vault-stored base URL.
 */
export type FetchMissReason =
  "no_credential" | "unauthorized" | "absent" | "unreachable" | "upstream_error";

/**
 * The outcome of a TARGETED single-item fetch. Distinct arms because collapsing
 * them is how a panel ends up telling a user to check credentials that are fine:
 * a bare `not_found` covered a dead credential, an offline machine, and a
 * genuinely absent item alike.
 *
 * `reason` is what lets that promise be kept — but it does not keep it on its
 * own, and this comment must not claim otherwise. It is REQUIRED: every
 * connector now supplies a cause, and a `not_found` site that omits one is a
 * compile error, not a silent regression to the old collapsed behaviour.
 */
export type FetchOneResult =
  | { readonly status: "indexed"; readonly itemId: string }
  | { readonly status: "not_found"; readonly reason: FetchMissReason }
  | { readonly status: "rate_limited" }
  | { readonly status: "unsupported_url" };

export interface Syncable {
  readonly serviceId: string;
  readonly defaultIntervalMs: number;
  readonly initialSyncDepthDays: number;
  sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult>;
  /**
   * OPTIONAL. A non-null return is a reason this service cannot run AT ALL right now. The
   * scheduler calls it FIRST in `runJob` — before the configured-ness check, the `sync.run`
   * egress append and any health transition — and PAUSES the service with that reason. A no-op
   * return from `sync()` instead would be recorded as a `sync_success` (overwriting the pause)
   * after the egress row had already been appended.
   */
  preflight?(): string | null;
  /**
   * OPTIONAL. Called by `connector remove` BEFORE it unregisters the service and deletes its items:
   * stop a run in flight so its end-of-run write cannot bring the deleted items back (Trivy writes
   * a whole pass in one batch at the end). Must not make later runs refuse: it is not a shutdown.
   */
  abortForRemoval?(): Promise<void>;
  /**
   * Fetch and index ONE item by its web URL.
   *
   * OPTIONAL, and the optionality does real work: 62 connectors do not move, and a service that
   * omits it makes a targeted fetch (`POST /v1/items/fetch` or `items.fetch` over IPC) answer
   * `no_targeted_fetch` rather than pretending. An implementation MUST write through `upsertIndexedItemForSync` so index depth is enforced
   * centrally and `resolve_key` is populated by the same write. It must NOT call the rate
   * limiter, append to the egress ledger, or check the fetch-host boundary — those are the
   * orchestrator's job in a later layer; duplicating them here would make this method untestable
   * in isolation.
   *
   * `unsupported_url` MUST be returned before any outbound request — the caller's URL regex
   * failed to match, so there is nothing yet to fetch. The targeted-fetch orchestrator
   * (`sync/targeted-fetch.ts`) retries once, query-stripped, whenever it sees this status, and
   * that retry is safe to make ONLY because this status is known to mean "no request was made
   * yet"; returning it after a real outbound call would make the orchestrator double it.
   *
   * `not_found` REQUIRES a `reason: FetchMissReason` naming the cause (missing credential,
   * unauthorized, genuinely absent, unreachable provider, or an upstream error) — see
   * `FetchOneResult`'s doc comment above. A `not_found` with no reason is a compile error, not an
   * option.
   *
   * `rate_limited` means the provider itself refused the request (e.g. an HTTP 429), NOT that the
   * orchestrator's own rate-limit token acquisition timed out — that case never reaches this
   * method at all. Return it only after the outbound request was actually made. Per I29, the
   * orchestrator has already appended the egress ledger row for this call before invoking
   * `fetchOne`, so a `rate_limited` return here does NOT mean the attempt was un-ledgered — the
   * request genuinely left the machine.
   */
  fetchOne?(ctx: SyncContext, url: string): Promise<FetchOneResult>;
  /**
   * OPTIONAL, for a connector with a daily call budget: takes the call `fetchOne` is about to make
   * from the day's budget, or answers false when none is left. Asked before the egress row, so a
   * fetch that is not made is not recorded as one. Synchronous, so two fetches cannot take the same
   * last call; a fetch that then ends without a request has still used its call.
   */
  reserveFetchOneCall?(ctx: SyncContext): boolean;
}

export interface SyncResult {
  cursor: string | null;
  itemsUpserted: number;
  itemsDeleted: number;
  hasMore: boolean;
  /**
   * When the next run is due (epoch ms), for a connector that spreads its calls over a day. It
   * wins over the interval and over `hasMore`: an unfinished pass goes on then, not at once.
   */
  nextSyncAt?: number;
  durationMs: number;
  bytesTransferred?: number;
  /** Items an extension returned that were not written, summed over the run. */
  dropped?: { undeclaredType: number; malformed: number; oversized: number };
  /**
   * Set when the run stopped before the end of the source (a fixed reason); nothing was pruned for
   * the part that was cut off.
   */
  truncated?: string;
}

export function retryAfterDateFromHeader(value: string | null, fallbackSeconds: number): Date {
  const fb = Number.isFinite(fallbackSeconds) && fallbackSeconds > 0 ? fallbackSeconds : 60;
  if (value === null) {
    return new Date(Date.now() + fb * 1000);
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return new Date(Date.now() + fb * 1000);
  }
  if (/^\d+$/.test(trimmed)) {
    const sec = Number.parseInt(trimmed, 10);
    if (Number.isFinite(sec) && sec >= 0) {
      return new Date(Date.now() + sec * 1000);
    }
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed);
  }
  return new Date(Date.now() + fb * 1000);
}

/**
 * Optional on `RateLimitError` / `UnauthenticatedError`, and on `SyncRequestFailedError` for a round
 * that takes several runs (`roundFailed`). A syncable that commits work page by page
 * within one run (the extension syncable) sets `resumeCursor` to the cursor of the LAST page whose
 * rows it committed before the stop; the scheduler persists it before its usual rate-limited /
 * unauthenticated arm, so the next run resumes there instead of re-walking the same pages. Absent,
 * the stored cursor is untouched.
 */
export interface SyncStopOptions {
  readonly resumeCursor?: string;
}

declare const CREDENTIAL_UNREADABLE: unique symbol;

/**
 * M4 for a connector whose saved credential this build cannot read (macOS Vault recovery). An
 * `unauthenticated` health event that carries one also sets `sync_state.configured = 1`
 * (`connectors/health.ts`), so the brand keeps that side effect to ONE producer:
 * `CredentialUnreadableError` in `sync/configured-probe.ts` (pinned by its test). A connector's own
 * 401 is a plain `UnauthenticatedError` and cannot carry it.
 */
export type CredentialUnreadableDetail = string & { readonly [CREDENTIAL_UNREADABLE]: true };

const RATE_LIMITED = "Rate limited";

export class RateLimitError extends Error {
  readonly retryAfter: Date;
  readonly resumeCursor: string | undefined;
  /** What the thrower said beyond "Rate limited", for the connector's status. */
  readonly reason: string | undefined;
  constructor(retryAfter: Date, message = RATE_LIMITED, options?: SyncStopOptions) {
    super(message);
    this.reason = message === RATE_LIMITED ? undefined : message;
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
    this.resumeCursor = options?.resumeCursor;
  }
}

export class UnauthenticatedError extends Error {
  readonly resumeCursor: string | undefined;
  constructor(message = "Connector authentication expired or revoked", options?: SyncStopOptions) {
    super(message);
    this.name = "UnauthenticatedError";
    this.resumeCursor = options?.resumeCursor;
  }
}

/**
 * The service refused or failed this run and nothing usable came back. The scheduler keeps the
 * cursor (or stores `resumeCursor`, when a round over several runs names one) and the last sync time, shows the message as the connector's error and tries again at the
 * connector's own interval, for ever. Build one only through `sync/request-failed.ts`: the message
 * is shown to the owner and may be read by a model, so it carries no URL, stderr text, account id,
 * address or response body.
 */
export class SyncRequestFailedError extends Error {
  readonly resumeCursor: string | undefined;
  constructor(message: string, options?: SyncStopOptions) {
    super(message);
    this.resumeCursor = options?.resumeCursor;
    this.name = "SyncRequestFailedError";
  }
}

/**
 * What the built-in syncs get for their `ensure…McpRunning`: they read the service themselves and never
 * call the connector's program. Starting it, or only pushing its idle time-out back, would keep it
 * running for as long as the sync is on.
 */
export function syncNeedsNoChild(): Promise<void> {
  return Promise.resolve();
}

export function syncNoopResult(cursor: string | null, t0: number): SyncResult {
  return {
    cursor,
    itemsUpserted: 0,
    itemsDeleted: 0,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
  };
}

export interface SyncSchedulerConfig {
  maxConcurrentSyncs: number;
  catchUpOnRestart: boolean;
}

export interface SyncStatus {
  serviceId: string;
  /** Why the last successful run did not read its source to the end; absent when it did. */
  stoppedEarly?: string;
  status: "ok" | "syncing" | "paused" | "backoff" | "error";
  lastSyncAt: number | null;
  nextSyncAt: number | null;
  intervalMs: number;
  itemCount: number;
  lastError: string | null;
  consecutiveFailures: number;
  healthState?: string;
  healthRetryAfterMs?: number | null;
  depth: "metadata_only" | "summary" | "full";
  enabled: boolean;
  /** Present while a sync of the service runs or waits for its turn. */
  progress?: SyncProgress;
}
