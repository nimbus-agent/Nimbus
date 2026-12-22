import { join } from "node:path";
import { asRecord } from "../connectors/unknown-record.ts";
import { collectIndexHealth } from "../db/index-health.ts";
import { runReadOnlySelect, SqlGuardError } from "../db/query-guard.ts";
import { rpcConfigExplain, rpcConfigValidate } from "./diagnostics-rpc/config.ts";
import {
  type DiagnosticsRpcContext,
  type DiagnosticsRpcOutcome,
  requireDb,
  serializeMetrics,
} from "./diagnostics-rpc/context.ts";
import {
  rpcDbBackupsList,
  rpcDbGetMeta,
  rpcDbRepair,
  rpcDbRestorePreview,
  rpcDbSetMeta,
  rpcDbSnapshotsList,
  rpcDbSnapshotsPrune,
  rpcDbSnapshotTake,
  rpcDbVerify,
} from "./diagnostics-rpc/database.ts";
import { rpcDiagSnapshot } from "./diagnostics-rpc/snapshot.ts";
import {
  rpcTelemetryDisableMark,
  rpcTelemetryGetStatus,
  rpcTelemetryPreview,
  rpcTelemetrySetEnabled,
} from "./diagnostics-rpc/telemetry.ts";
import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";
import { rpcIndexQueryItems } from "./query-items-rpc.ts";

export type { DiagnosticsRpcContext } from "./diagnostics-rpc/context.ts";
export { buildSandboxDiagPayload } from "./diagnostics-rpc/snapshot.ts";

export { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";

function rpcIndexMetrics(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  return { kind: "hit", value: serializeMetrics(requireDb(ctx)) };
}

/**
 * `index.health` — the quality report behind `nimbus index health`.
 *
 * Unlike `serializeMetrics` above, this returns `collectIndexHealth`'s object directly rather than
 * through a hand-built allow-list. That is a deliberate difference, not an oversight: the metrics
 * payload is a shared gauge surface where a hand-built list stops a new internal field leaking into
 * `diag.snapshot` by accident. `IndexHealth` is a purpose-built report type with one consumer, so a
 * second list would only be a place for the two to drift — the exact failure `prFileCoverage` hit
 * on the other path.
 */
function rpcIndexHealth(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const raw = rec?.["staleThresholdDays"];
  if (raw !== undefined && (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0)) {
    throw new DiagnosticsRpcError(
      -32602,
      "staleThresholdDays must be a non-negative finite number",
    );
  }
  const opts = raw === undefined ? {} : { staleThresholdDays: raw };
  return { kind: "hit", value: collectIndexHealth(requireDb(ctx), opts) };
}

async function rpcIndexQuerySql(
  params: unknown,
  ctx: DiagnosticsRpcContext,
): Promise<DiagnosticsRpcOutcome> {
  const rec = asRecord(params);
  // `--sql` reads the current database; a time-travel answer from arbitrary SQL cannot be honest.
  if (rec?.["at"] !== undefined && rec["at"] !== null) {
    throw new DiagnosticsRpcError(
      -32602,
      "index.querySql does not support at (it reads the current index)",
    );
  }
  const sql = typeof rec?.["sql"] === "string" ? rec["sql"] : "";
  try {
    const dbPath = join(ctx.dataDir, "nimbus.db");
    const rows = await runReadOnlySelect(dbPath, sql);
    return { kind: "hit", value: { rows, meta: { count: rows.length } } };
  } catch (e) {
    if (e instanceof SqlGuardError) {
      throw new DiagnosticsRpcError(-32602, e.message);
    }
    throw e;
  }
}

function rpcDiagSlowQueries(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  let limit = 50;
  if (rec !== undefined && typeof rec["limit"] === "number" && Number.isFinite(rec["limit"])) {
    limit = Math.min(500, Math.max(1, Math.floor(rec["limit"])));
  }
  const rawSinceSlow = rec?.["sinceMs"];
  const sinceMs =
    typeof rawSinceSlow === "number" && Number.isFinite(rawSinceSlow)
      ? Math.floor(rawSinceSlow)
      : 0;
  const d = requireDb(ctx);
  const hasTable = d
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='slow_query_log'")
    .get() as { 1: number } | null;
  if (hasTable === null) {
    return { kind: "hit", value: { rows: [] } };
  }
  const rows = d
    .query(
      `SELECT id, query_text, latency_ms, query_type, recorded_at
           FROM slow_query_log WHERE recorded_at >= ? ORDER BY recorded_at DESC LIMIT ?`,
    )
    .all(sinceMs, limit) as Record<string, unknown>[];
  return { kind: "hit", value: { rows } };
}

function rpcAskExplainLast(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = ctx.askExplainRecorder?.last();
  if (rec === undefined) {
    // Deliberately NOT an empty report: the ring is in memory only, so "nothing since the
    // gateway started" is a different statement from "no ask ever happened" (spec §4.1).
    return { kind: "hit", value: { record: null, reason: "no_ask_since_start" } };
  }
  return { kind: "hit", value: { record: rec } };
}

export function dispatchDiagnosticsRpc(
  method: string,
  params: unknown,
  ctx: DiagnosticsRpcContext,
): DiagnosticsRpcOutcome | Promise<DiagnosticsRpcOutcome> {
  switch (method) {
    case "config.validate":
      return rpcConfigValidate(ctx);
    case "config.explain":
      return rpcConfigExplain(params, ctx);
    case "telemetry.disableMark":
      return rpcTelemetryDisableMark(ctx);
    case "db.verify":
      return rpcDbVerify(ctx);
    case "db.repair":
      return rpcDbRepair(params, ctx);
    case "db.snapshot.take":
      return rpcDbSnapshotTake(ctx);
    case "db.snapshots.list":
      return rpcDbSnapshotsList(ctx);
    case "db.backups.list":
      return rpcDbBackupsList(ctx);
    case "db.snapshots.prune":
      return rpcDbSnapshotsPrune(params, ctx);
    case "db.restore.preview":
      return rpcDbRestorePreview(params, ctx);
    case "db.getMeta":
      return rpcDbGetMeta(params, ctx);
    case "db.setMeta":
      return rpcDbSetMeta(params, ctx);
    case "index.metrics":
      return rpcIndexMetrics(ctx);
    case "index.health":
      return rpcIndexHealth(params, ctx);
    case "index.queryItems":
      return { kind: "hit", value: rpcIndexQueryItems(params, ctx.localIndex) };
    case "index.querySql":
      return rpcIndexQuerySql(params, ctx);
    case "diag.slowQueries":
      return rpcDiagSlowQueries(params, ctx);
    case "telemetry.preview":
      return rpcTelemetryPreview(ctx);
    case "diag.snapshot":
      return rpcDiagSnapshot(ctx);
    case "ask.explainLast":
      return rpcAskExplainLast(ctx);
    case "telemetry.getStatus":
      return rpcTelemetryGetStatus(ctx);
    case "telemetry.setEnabled":
      return rpcTelemetrySetEnabled(params, ctx);
    case "diag.getVersion": {
      return {
        kind: "hit",
        value: {
          version: ctx.gatewayVersion,
          commit: process.env["NIMBUS_BUILD_COMMIT"] ?? null,
          buildId: process.env["NIMBUS_BUILD_ID"] ?? null,
          uptimeMs: Date.now() - ctx.startedAtMs,
        },
      };
    }
    default:
      return { kind: "miss" };
  }
}
