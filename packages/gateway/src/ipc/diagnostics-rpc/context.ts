/** What the diagnostics methods are given, and the lookups and index figures several of them share. */

import type { Database } from "bun:sqlite";
import type { FleetDroppedJob, FleetJobChecker } from "../../config/fleet-toml.ts";
import { collectIndexMetrics } from "../../db/metrics.ts";
import { collectStorage } from "../../db/storage-report.ts";
import type { EmbeddingReadiness } from "../../embedding/embedding-readiness.ts";
import type { AskExplainRecorder } from "../../engine/ask-explain-recorder.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import type { AgentLatencyRecorder } from "../../telemetry/agent-latency.ts";
import type { ConsentCoordinator } from "../consent.ts";
import type { UnreadableVaultLedger } from "../diag-vault-recovery.ts";
import { DiagnosticsRpcError } from "../diagnostics-rpc-error.ts";

export type DiagnosticsRpcContext = {
  readonly dataDir: string;
  readonly configDir: string;
  readonly localIndex?: LocalIndex;
  readonly consent: ConsentCoordinator;
  readonly gatewayVersion: string;
  readonly startedAtMs: number;
  readonly sandboxRunner?: SandboxRunner;
  /**
   * Live embedding-runtime readiness, so `nimbus doctor` can report a dead semantic search.
   * Optional because a gateway assembled without an embedding runtime has nothing to report —
   * the CLI stays silent on a missing field rather than inventing a verdict (#1396).
   */
  readonly embeddingReadiness?: () => EmbeddingReadiness;
  readonly autoUpdateDiag?: {
    cachedUpdatesCount: () => number;
    intervalHours: number;
    airGapBlocked: boolean;
  };
  /**
   * `nimbus explain last` (spec §3). Reads the in-memory bounded ring only — no `localIndex`/
   * `dataDir` dependency, unlike the `index.*` diagnostics above. Undefined when the gateway
   * was assembled without it (should not happen in production, since `platform/assemble.ts`
   * always constructs one; a test context may omit it).
   */
  readonly askExplainRecorder?: AskExplainRecorder;
  /**
   * Source of the telemetry payload's `agent_invocation_latency_p50_ms`/`_p95_ms` for
   * `telemetry.preview` and `telemetry.getStatus`, the SAME instance the opt-in flush reads, so the
   * preview shows what would be sent. Absent (a test context) reports `0`/`0`.
   */
  readonly agentLatencyRecorder?: AgentLatencyRecorder;
  /**
   * The running fleet's current job drops, for `diag.snapshot` and `nimbus doctor`. Injected from
   * `platform/assemble.ts` so `ipc/` never imports `fleet/`. Absent reports none.
   */
  readonly fleetDroppedJobs?: () => readonly FleetDroppedJob[];
  /** The semantic job check (`fleet/fleet-job-check.ts`), so `config.explain` agrees with the fleet. */
  readonly fleetJobCheck?: FleetJobChecker;
  readonly vaultLedger?: UnreadableVaultLedger; // `diag.snapshot.vaultRecovery` (key names only)
};

export function requireLocalIndex(ctx: DiagnosticsRpcContext): LocalIndex {
  const li = ctx.localIndex;
  if (li === undefined) {
    throw new DiagnosticsRpcError(-32603, "Local index is not available");
  }
  return li;
}

export function requireDb(ctx: DiagnosticsRpcContext): Database {
  return requireLocalIndex(ctx).getDatabase();
}

/**
 * The `index` payload for BOTH `index.metrics` and `diag.snapshot` — the two RPCs share this one
 * function, so a field is either on both or on neither.
 *
 * It is a HAND-BUILT allow-list, not a spread of `collectIndexMetrics()`. A field added to
 * `IndexMetrics` and not added here never crosses the IPC seam, and nothing fails: the gateway
 * struct test still passes, the CLI still compiles, and the consumer-side line simply never
 * renders. `prFileCoverage` shipped exactly that way. The guard is the seam test
 * "diag.snapshot carries prFileCoverage across the IPC seam" in
 * `diagnostics-rpc.health-and-snapshot.test.ts`: it reads what this returns, not a hand-made value.
 */
export function serializeMetrics(db: Database): Record<string, unknown> {
  const m = collectIndexMetrics(db);
  const lastSync: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(m.lastSuccessfulSyncByConnector)) {
    lastSync[k] = v === null ? null : v.getTime();
  }
  return {
    itemCountByService: m.itemCountByService,
    totalItems: m.totalItems,
    indexSizeBytes: m.indexSizeBytes,
    bodyBytes: m.bodyBytes,
    ftsIndexBytes: m.ftsIndexBytes,
    embeddingCoveragePercent: m.embeddingCoveragePercent,
    lastSuccessfulSyncByConnector: lastSync,
    queryLatencyP50Ms: m.queryLatencyP50Ms,
    queryLatencyP95Ms: m.queryLatencyP95Ms,
    queryLatencyP99Ms: m.queryLatencyP99Ms,
    prFileCoverage: m.prFileCoverage,
    storage: collectStorage(db),
  };
}

export type DiagnosticsRpcOutcome = { kind: "hit"; value: unknown } | { kind: "miss" };
