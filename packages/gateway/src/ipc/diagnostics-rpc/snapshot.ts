/** `diag.snapshot`: one reply with the health of the connectors, index, search, sandbox and extensions. */

import type { Database } from "bun:sqlite";
import { listWatchers } from "../../automation/watcher-store.ts";
import { getAllConnectorHealth } from "../../connectors/health.ts";
import { preT2DisabledCount, signatureDisabledRegistry } from "../../extensions/hard-disable.ts";
import { isVecLoaded, lastVecLoadFailure } from "../../index/sqlite-vec-load.ts";
import {
  type SandboxNetworkPosture,
  sandboxNetworkPosture,
} from "../../platform/sandbox/sandbox-posture.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../../platform/sqlite-runtime.ts";
import { diagAuditTailRow } from "../diag-audit-tail.ts";
import { vaultRecoverySnapshotPart } from "../diag-vault-recovery.ts";
import { buildConfigLayers } from "./config.ts";
import {
  type DiagnosticsRpcContext,
  type DiagnosticsRpcOutcome,
  requireDb,
  requireLocalIndex,
  serializeMetrics,
} from "./context.ts";

export function buildSandboxDiagPayload(runner: SandboxRunner | undefined): {
  platform_capabilities: {
    network: SandboxNetworkPosture;
    reason: string | null;
  };
  linux_helper: { available: boolean; reason: string | null } | null;
  stale_rules_count: number;
} {
  if (runner === undefined) {
    return {
      platform_capabilities: {
        network: "all_or_nothing",
        reason: "sandbox runner unavailable",
      },
      linux_helper: null,
      stale_rules_count: 0,
    };
  }
  const network = sandboxNetworkPosture(runner);
  const reason = runner.degradedReason();
  const linux_helper =
    runner.platform === "linux" ? { available: runner.isFullyActive(), reason } : null;
  return {
    platform_capabilities: { network, reason },
    linux_helper,
    stale_rules_count: 0,
  };
}

function serializeHealthSnapshot(
  s: import("../../connectors/health.ts").ConnectorHealthSnapshot,
): Record<string, unknown> {
  const o: Record<string, unknown> = {
    connectorId: s.connectorId,
    state: s.state,
    backoffAttempt: s.backoffAttempt,
  };
  if (s.retryAfter !== undefined) {
    o["retryAfterMs"] = s.retryAfter.getTime();
  }
  if (s.backoffUntil !== undefined) {
    o["backoffUntilMs"] = s.backoffUntil.getTime();
  }
  if (s.lastError !== undefined) {
    o["lastError"] = s.lastError;
  }
  if (s.lastSuccessfulSync !== undefined) {
    o["lastSuccessfulSyncMs"] = s.lastSuccessfulSync.getTime();
  }
  if (s.lastSyncAttempt !== undefined) {
    o["lastSyncAttemptMs"] = s.lastSyncAttempt.getTime();
  }
  return o;
}

/**
 * Whether sqlite-vec is actually loaded on the gateway's own connection, and if not, why.
 *
 * Before this, the answer lived only in a `log.debug` line that the default logger suppresses —
 * which is how issue #1029 stayed open for five weeks with nobody having seen the underlying
 * error. `nimbus doctor` reads this field, so a user can ask instead of re-running the gateway
 * with `NIMBUS_LOG_LEVEL=debug`.
 *
 * The probe is one prepared `SELECT vec_version()`; `diag.snapshot` is polled by the desktop, and
 * that is orders of magnitude cheaper than the GROUP BY scans this same handler already runs for
 * `index`. `ensureFullSqlite()` is memoised, so reading it here installs nothing.
 */
function buildVectorSearchDiag(db: Database): Record<string, unknown> {
  const loaded = isVecLoaded(db);
  const failure = lastVecLoadFailure();
  const sqlite = ensureFullSqlite();
  return {
    loaded,
    sqliteRuntimeState: sqlite.state,
    sqliteRuntimeDetail: sqlite.detail,
    ...(loaded || failure === undefined
      ? {}
      : {
          upstreamError: failure.upstreamError,
          sidecarPath: failure.sidecarPath,
          sidecarError: failure.sidecarError,
        }),
  };
}

export function rpcDiagSnapshot(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const d = requireDb(ctx);
  const watchers = listWatchers(d).map((w) => ({
    id: w.id,
    name: w.name,
    enabled: w.enabled === 1,
    lastFiredAtMs: w.last_fired_at,
  }));
  return {
    kind: "hit",
    value: {
      gateway: {
        version: ctx.gatewayVersion,
        uptimeMs: Date.now() - ctx.startedAtMs,
      },
      connectorHealth: getAllConnectorHealth(d).map(serializeHealthSnapshot),
      index: serializeMetrics(d),
      embedding: ctx.embeddingReadiness?.(),
      vectorSearch: buildVectorSearchDiag(d),
      hitl: { pendingConsentRequests: ctx.consent.pendingCount() },
      watchers,
      auditLogTail: requireLocalIndex(ctx).listAudit(10).map(diagAuditTailRow),
      extensions: {
        disabled_pre_t2: preT2DisabledCount(),
        signature_disabled_count: signatureDisabledRegistry.count(),
        ...(ctx.autoUpdateDiag === undefined
          ? {}
          : {
              auto_update: {
                cached_updates_count: ctx.autoUpdateDiag.cachedUpdatesCount(),
                interval_hours: ctx.autoUpdateDiag.intervalHours,
                air_gap_blocked: ctx.autoUpdateDiag.airGapBlocked,
              },
            }),
      },
      sandbox: buildSandboxDiagPayload(ctx.sandboxRunner),
      configLayers: buildConfigLayers(ctx),
      ...vaultRecoverySnapshotPart(ctx.vaultLedger),
    },
  };
}
