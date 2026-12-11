import type { Database } from "bun:sqlite";
import { existsSync, lstatSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { listWatchers } from "../automation/watcher-store.ts";
import { CATALOG_AGENT_NAMES } from "../catalog/agent-catalog.ts";
import { describeAgentVisibility, resolveAgentVisibility } from "../catalog/agent-visibility.ts";
import { explainConfig } from "../config/config-explain.ts";
import type { FleetDroppedJob, FleetJobChecker } from "../config/fleet-toml.ts";
import { getLayeredConfig } from "../config/layered-config.ts";
import { getAllConnectorHealth } from "../connectors/health.ts";
import { asRecord } from "../connectors/unknown-record.ts";
import { listMigrationBackups } from "../db/backups-list.ts";
import { collectIndexHealth } from "../db/index-health.ts";
import { collectIndexMetrics } from "../db/metrics.ts";
import { runReadOnlySelect, SqlGuardError } from "../db/query-guard.ts";
import { formatRepairReport, repairIndex } from "../db/repair.ts";
import { listSnapshots, previewRestore, pruneSnapshots, takeSnapshot } from "../db/snapshot.ts";
import { formatVerifyResult, verifyIndex } from "../db/verify.ts";
import type { EmbeddingReadiness } from "../embedding/embedding-readiness.ts";
import type { AskExplainRecorder } from "../engine/ask-explain-recorder.ts";
import { preT2DisabledCount, signatureDisabledRegistry } from "../extensions/hard-disable.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { LocalIndex as LocalIndexClass } from "../index/local-index.ts";
import { isVecLoaded, lastVecLoadFailure } from "../index/sqlite-vec-load.ts";
import {
  type SandboxNetworkPosture,
  sandboxNetworkPosture,
} from "../platform/sandbox/sandbox-posture.ts";
import type { SandboxRunner } from "../platform/sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import { describeSourceMapping, resolveSourceMapping } from "../sources/source-mapping.ts";
import type { AgentLatencyRecorder } from "../telemetry/agent-latency.ts";
import { buildTelemetryPreview } from "../telemetry/collector.ts";
import type { ConsentCoordinator } from "./consent.ts";
import { diagAuditTailRow } from "./diag-audit-tail.ts";
import { type UnreadableVaultLedger, vaultRecoverySnapshotPart } from "./diag-vault-recovery.ts";
import { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";
import { rpcIndexQueryItems } from "./query-items-rpc.ts";

export { DiagnosticsRpcError } from "./diagnostics-rpc-error.ts";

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

/** The recorder's percentiles as `buildTelemetryPreview` params; empty when none is wired. */
function agentLatencyPreviewParams(ctx: DiagnosticsRpcContext): {
  agentInvocationLatencyP50Ms?: number;
  agentInvocationLatencyP95Ms?: number;
} {
  const p = ctx.agentLatencyRecorder?.percentiles();
  return p === undefined
    ? {}
    : { agentInvocationLatencyP50Ms: p.p50Ms, agentInvocationLatencyP95Ms: p.p95Ms };
}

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

function requireLocalIndex(ctx: DiagnosticsRpcContext): LocalIndex {
  const li = ctx.localIndex;
  if (li === undefined) {
    throw new DiagnosticsRpcError(-32603, "Local index is not available");
  }
  return li;
}

function requireDb(ctx: DiagnosticsRpcContext): Database {
  return requireLocalIndex(ctx).getDatabase();
}

function serializeHealthSnapshot(
  s: import("../connectors/health.ts").ConnectorHealthSnapshot,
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
 * The `index` payload for BOTH `index.metrics` and `diag.snapshot` — the two RPCs share this one
 * function, so a field is either on both or on neither.
 *
 * It is a HAND-BUILT allow-list, not a spread of `collectIndexMetrics()`. A field added to
 * `IndexMetrics` and not added here never crosses the IPC seam, and nothing fails: the gateway
 * struct test still passes, the CLI still compiles, and the consumer-side line simply never
 * renders. `prFileCoverage` shipped exactly that way. The guard is the seam test
 * "diag.snapshot carries prFileCoverage across the IPC seam" in `diagnostics-rpc.test.ts`, which
 * asserts on the value this function returns rather than on a hand-built payload.
 */
function serializeMetrics(db: Database): Record<string, unknown> {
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
  };
}

type DiagnosticsRpcOutcome = { kind: "hit"; value: unknown } | { kind: "miss" };

/**
 * `schema_version` is checked on the EFFECTIVE config's root keys (above any header), so a
 * profile file holding only the keys it changes inherits it from `nimbus.toml` and is not warned.
 */
function rpcConfigValidate(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const snap = getLayeredConfig(ctx.configDir).snapshot();
  const errors = snap.layers
    .filter((l) => l.readError !== undefined)
    .map((l) => `could not read ${l.layer.path}: ${l.readError ?? ""}`);
  const userLayerExists = snap.layers.some(
    (l) => l.exists && (l.layer.kind === "base" || l.layer.kind === "profile"),
  );
  if (!userLayerExists) {
    if (errors.length === 0) errors.push("nimbus.toml not found");
    return { kind: "hit", value: { ok: false, errors, warnings: [] } };
  }
  const warnings: string[] = [];
  const hasSchemaVersion = snap.doc.sections.some(
    (s) =>
      s.header === null &&
      s.entries.some((e) => e.key === "schema_version" && /^\d+$/.test(e.valRaw.trim())),
  );
  if (!hasSchemaVersion) {
    warnings.push(
      "schema_version = <integer> is recommended in nimbus.toml; missing key uses legacy defaults",
    );
  }
  return { kind: "hit", value: { ok: errors.length === 0, errors, warnings } };
}

function rpcConfigExplain(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const path = asRecord(params)?.["path"];
  if (path !== undefined && typeof path !== "string") {
    throw new DiagnosticsRpcError(-32602, "config.explain: path must be a string");
  }
  const reader = getLayeredConfig(ctx.configDir);
  return {
    kind: "hit",
    value: explainConfig(reader, path, undefined, {
      ...(ctx.fleetJobCheck === undefined ? {} : { fleetJobCheck: ctx.fleetJobCheck }),
      agentVisibilityNotes: () =>
        describeAgentVisibility(resolveAgentVisibility(reader.snapshot(), CATALOG_AGENT_NAMES)),
      sourceMappingNotes: () => describeSourceMapping(resolveSourceMapping(reader.snapshot())),
    }),
  };
}

function buildConfigLayers(ctx: DiagnosticsRpcContext): unknown {
  const reader = getLayeredConfig(ctx.configDir);
  const snap = reader.snapshot();
  return {
    runningProfile: reader.profile.name,
    // Where the running name came from: a restart re-resolves only a marker/default profile.
    runningProfileSource: reader.profile.source,
    markerProfile: reader.markerProfile(),
    // BASENAMES only: diag.snapshot is LAN-callable and renderer-exposed, and an absolute config
    // path carries the username. `config.explain` (LAN-forbidden) keeps the full path.
    layers: snap.layers.map((l) => ({
      kind: l.layer.kind,
      id: l.layer.id,
      path: basename(l.layer.path),
      exists: l.exists,
      // An fs error message can quote the path it failed on; keep it to the basename too.
      ...(l.readError !== undefined
        ? { readError: l.readError.replaceAll(l.layer.path, basename(l.layer.path)) }
        : {}),
    })),
    // The pack store makes every reason and the list error basename-safe, so these carry no path.
    activePacks: [...snap.activePacks],
    skippedPacks: snap.skippedPacks.map((p) => ({ packId: p.packId, reason: p.reason })),
    ...(snap.packListError !== undefined ? { packListError: snap.packListError } : {}),
    // What the RUNNING fleet used. Basenames only, and a path quoted inside a reason is cut to its
    // basename too, the same rule as `readError` above.
    droppedFleetJobs: (ctx.fleetDroppedJobs?.() ?? []).map((d) => ({
      name: d.name,
      layerKind: d.layer.kind,
      layerId: d.layer.id,
      file: basename(d.layer.path),
      reason: d.reason.replaceAll(d.layer.path, basename(d.layer.path)),
    })),
  };
}

function assertTelemetryDisablePathSafe(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      throw new DiagnosticsRpcError(
        -32603,
        "Refusing to write telemetry marker: path is a symlink",
      );
    }
  } catch (e: unknown) {
    if (e instanceof DiagnosticsRpcError) {
      throw e;
    }
    if (e !== null && typeof e === "object" && "code" in e && e.code === "ENOENT") {
      return;
    }
    throw e;
  }
}

function resolvedPathOrLogical(dir: string): string {
  const logical = resolve(dir);
  try {
    return realpathSync(logical);
  } catch {
    return logical;
  }
}

function isResolvedDirUnderOsTemp(candidate: string): boolean {
  const tmpRoot = resolvedPathOrLogical(tmpdir());
  const dir = resolvedPathOrLogical(candidate);
  if (dir === tmpRoot) {
    return true;
  }
  const rel = relative(tmpRoot, dir);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function rpcTelemetryDisableMark(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  if (isResolvedDirUnderOsTemp(ctx.dataDir)) {
    throw new DiagnosticsRpcError(
      -32603,
      "Refusing to write telemetry marker: data directory must not be under the OS temporary directory",
    );
  }
  const p = join(ctx.dataDir, ".nimbus-telemetry-disabled");
  assertTelemetryDisablePathSafe(p);
  writeFileSync(p, `${String(Date.now())}\n`, { mode: 0o600 });
  return { kind: "hit", value: { ok: true } };
}

function rpcDbVerify(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const r = verifyIndex(requireDb(ctx), LocalIndexClass.SCHEMA_VERSION);
  return {
    kind: "hit",
    value: {
      clean: r.clean,
      findings: r.findings,
      formatted: formatVerifyResult(r).output,
      exitCode: formatVerifyResult(r).exitCode,
    },
  };
}

function rpcDbRepair(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const confirm = rec?.["confirm"] === true;
  if (!confirm) {
    throw new DiagnosticsRpcError(-32602, "Repair requires confirm: true (CLI: pass --yes)");
  }
  const report = repairIndex(requireDb(ctx), LocalIndexClass.SCHEMA_VERSION);
  return { kind: "hit", value: { report, formatted: formatRepairReport(report) } };
}

function rpcDbSnapshotTake(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const path = takeSnapshot(requireDb(ctx), ctx.dataDir);
  return { kind: "hit", value: { path } };
}

function rpcDbSnapshotsList(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const entries = listSnapshots(ctx.dataDir);
  return {
    kind: "hit",
    value: entries.map((e) => ({
      filename: e.filename,
      timestampMs: e.timestampMs,
      compressedSizeBytes: e.compressedSizeBytes,
      path: e.path,
    })),
  };
}

function rpcDbBackupsList(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  return { kind: "hit", value: listMigrationBackups(ctx.dataDir) };
}

function rpcDbSnapshotsPrune(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  if (rec?.["confirm"] !== true) {
    throw new DiagnosticsRpcError(-32602, "Prune requires confirm: true (CLI: pass --yes)");
  }
  const keepRaw = rec?.["keepLast"];
  const keepLast =
    typeof keepRaw === "number" && Number.isFinite(keepRaw)
      ? Math.min(100, Math.max(1, Math.floor(keepRaw)))
      : 7;
  const deleted = pruneSnapshots(ctx.dataDir, keepLast);
  return { kind: "hit", value: { deleted, keepLast } };
}

function rpcDbRestorePreview(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const path = typeof rec?.["path"] === "string" ? rec["path"].trim() : "";
  if (path === "") {
    throw new DiagnosticsRpcError(-32602, "Missing path");
  }
  const preview = previewRestore(requireDb(ctx), path);
  return { kind: "hit", value: preview };
}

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

function rpcDbGetMeta(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const key = typeof rec?.["key"] === "string" ? rec["key"] : "";
  if (key === "") {
    throw new DiagnosticsRpcError(-32602, "Missing key");
  }
  try {
    return { kind: "hit", value: { value: requireLocalIndex(ctx).getMeta(key) } };
  } catch (e) {
    throw new DiagnosticsRpcError(-32602, e instanceof Error ? e.message : String(e));
  }
}

function rpcDbSetMeta(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const key = typeof rec?.["key"] === "string" ? rec["key"] : "";
  const value = typeof rec?.["value"] === "string" ? rec["value"] : undefined;
  if (key === "" || value === undefined) {
    throw new DiagnosticsRpcError(-32602, "Missing key or value");
  }
  try {
    requireLocalIndex(ctx).setMeta(key, value);
    return { kind: "hit", value: { ok: true } };
  } catch (e) {
    throw new DiagnosticsRpcError(-32602, e instanceof Error ? e.message : String(e));
  }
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

function rpcTelemetryPreview(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  if (existsSync(join(ctx.dataDir, ".nimbus-telemetry-disabled"))) {
    return {
      kind: "hit",
      value: {
        disabled: true,
        message: "Telemetry disabled via nimbus telemetry disable (local marker file).",
      },
    };
  }
  const d = requireDb(ctx);
  const m = collectIndexMetrics(d);
  return {
    kind: "hit",
    value: buildTelemetryPreview({
      nimbusVersion: ctx.gatewayVersion,
      queryLatencyP50Ms: m.queryLatencyP50Ms,
      queryLatencyP95Ms: m.queryLatencyP95Ms,
      queryLatencyP99Ms: m.queryLatencyP99Ms,
      db: d,
      ...agentLatencyPreviewParams(ctx),
    }),
  };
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

function rpcDiagSnapshot(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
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
    case "telemetry.getStatus": {
      const disabled = existsSync(join(ctx.dataDir, ".nimbus-telemetry-disabled"));
      if (disabled) return { kind: "hit", value: { enabled: false } };
      if (ctx.localIndex === undefined) {
        return { kind: "hit", value: { enabled: true } };
      }
      const d = ctx.localIndex.getDatabase();
      const m = collectIndexMetrics(d);
      const preview = buildTelemetryPreview({
        nimbusVersion: ctx.gatewayVersion,
        queryLatencyP50Ms: m.queryLatencyP50Ms,
        queryLatencyP95Ms: m.queryLatencyP95Ms,
        queryLatencyP99Ms: m.queryLatencyP99Ms,
        db: d,
        ...agentLatencyPreviewParams(ctx),
      });
      return { kind: "hit", value: { enabled: true, ...preview } };
    }
    case "telemetry.setEnabled": {
      const p = params as { enabled?: unknown } | null;
      if (p === null || typeof p.enabled !== "boolean") {
        throw new DiagnosticsRpcError(-32602, "telemetry.setEnabled requires enabled:boolean");
      }
      const markerPath = join(ctx.dataDir, ".nimbus-telemetry-disabled");
      if (p.enabled) {
        if (existsSync(markerPath)) {
          assertTelemetryDisablePathSafe(markerPath);
          unlinkSync(markerPath);
        }
      } else {
        assertTelemetryDisablePathSafe(markerPath);
        writeFileSync(markerPath, `${String(Date.now())}\n`, { mode: 0o600 });
      }
      return { kind: "hit", value: { enabled: p.enabled } };
    }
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
