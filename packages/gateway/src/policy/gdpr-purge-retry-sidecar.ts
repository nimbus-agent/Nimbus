import type { Database } from "bun:sqlite";

import { appendAuditEntry } from "../db/audit-chain.ts";
import { signDeletionRecord } from "./deletion-record.ts";
import { type RetryDeps, retryPendingPurges } from "./gdpr-purge-retry.ts";
import { GdprPurgeStore } from "./gdpr-purge-store.ts";

/** Default cadence for the purge-retry sidecar (5 min). */
export const GDPR_PURGE_RETRY_INTERVAL_MS = 5 * 60 * 1000;

export interface GdprPurgeRetryDepsOptions {
  /**
   * Send `federation.purge` to a peer; returns the signed deletion record string,
   * or null if the peer is unreachable / has not yet approved. Defaults to a no-op
   * (always-null) retry — the concrete over-the-wire request lands in Task 26.
   */
  readonly requestPurge?: (peerId: string) => Promise<string | null>;
  /** Anchor Ed25519 signing seed (base64). Never leaves this closure. */
  readonly anchorPrivkeyB64: string;
  /** Cadence override (ms); defaults to {@link GDPR_PURGE_RETRY_INTERVAL_MS}. */
  readonly intervalMs?: number;
  /** Clock source; defaults to Date.now. Injected in tests. */
  readonly nowMs?: () => number;
}

export interface StartGdprPurgeRetryOptions
  extends Omit<GdprPurgeRetryDepsOptions, "anchorPrivkeyB64"> {
  /**
   * Resolve the anchor Ed25519 seed (base64) from the Vault. Called once per cycle that has an open
   * job, never cached, so a rotation (`nimbus panic`) takes effect at the next cycle instead of the
   * old, possibly stolen, seed signing until restart. The seed never leaves the cycle.
   */
  readonly anchorPrivkeyB64: () => Promise<string>;
}

export interface GdprPurgeRetryHandle {
  stop(): void;
}

/**
 * Build the {@link RetryDeps} for the GDPR purge-retry tick. The completion
 * signature is an aggregate {@link signDeletionRecord} over a minimal, deterministic
 * job summary; when a job closes, a `team.purge.completed` audit entry is appended
 * with that aggregate signature so the compliance ledger records the closure.
 */
export function buildGdprPurgeRetryDeps(db: Database, opts: GdprPurgeRetryDepsOptions): RetryDeps {
  const clock = opts.nowMs ?? Date.now;
  const store = new GdprPurgeStore(db);
  const requestPurge = opts.requestPurge ?? (() => Promise.resolve(null));
  return {
    store,
    requestPurge,
    nowMs: clock,
    signCompletion: (jobId: string): string => {
      const at = clock();
      const sig = signDeletionRecord(
        { externalId: jobId, peerId: jobId, deletedCount: 0, at },
        opts.anchorPrivkeyB64,
      );
      appendAuditEntry(db, {
        actionType: "team.purge.completed",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({ job_id: jobId, completion_sig: sig }),
        timestamp: at,
      });
      return sig;
    },
  };
}

/**
 * Run one purge-retry tick immediately, then on an interval. Each tick is isolated
 * (a thrown tick never escapes). Returns a stop handle to clear the timer; push it
 * onto the sidecar stop list.
 */
export function startGdprPurgeRetry(
  db: Database,
  opts: StartGdprPurgeRetryOptions,
): GdprPurgeRetryHandle {
  const interval = opts.intervalMs ?? GDPR_PURGE_RETRY_INTERVAL_MS;
  const store = new GdprPurgeStore(db);
  const cycle = async (): Promise<void> => {
    // No open job, no keychain read.
    if (store.openJobIds().length === 0) return;
    const anchorPrivkeyB64 = await opts.anchorPrivkeyB64();
    await retryPendingPurges(buildGdprPurgeRetryDeps(db, { ...opts, anchorPrivkeyB64 }));
  };
  let inFlight = false;
  const tick = (): void => {
    // Skip this tick if a previous async pass is still running — overlapping passes
    // could duplicate peer requests and race completion/audit writes.
    if (inFlight) return;
    inFlight = true;
    void cycle()
      .catch(() => {
        // Best-effort maintenance — never crash the scheduler.
      })
      .finally(() => {
        inFlight = false;
      });
  };
  tick();
  const timer = setInterval(tick, interval);
  return { stop: () => clearInterval(timer) };
}
