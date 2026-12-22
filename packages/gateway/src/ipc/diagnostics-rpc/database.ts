/** `db.*`: verify, repair, snapshots, backups and the metadata table. */

import { asRecord } from "../../connectors/unknown-record.ts";
import { listMigrationBackups } from "../../db/backups-list.ts";
import { formatRepairReport, repairIndex } from "../../db/repair.ts";
import { listSnapshots, previewRestore, pruneSnapshots, takeSnapshot } from "../../db/snapshot.ts";
import { formatVerifyResult, verifyIndex } from "../../db/verify.ts";
import { LocalIndex as LocalIndexClass } from "../../index/local-index.ts";
import { DiagnosticsRpcError } from "../diagnostics-rpc-error.ts";
import {
  type DiagnosticsRpcContext,
  type DiagnosticsRpcOutcome,
  requireDb,
  requireLocalIndex,
} from "./context.ts";

export function rpcDbVerify(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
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

export function rpcDbRepair(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const confirm = rec?.["confirm"] === true;
  if (!confirm) {
    throw new DiagnosticsRpcError(-32602, "Repair requires confirm: true (CLI: pass --yes)");
  }
  const report = repairIndex(requireDb(ctx), LocalIndexClass.SCHEMA_VERSION);
  return { kind: "hit", value: { report, formatted: formatRepairReport(report) } };
}

export function rpcDbSnapshotTake(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  const path = takeSnapshot(requireDb(ctx), ctx.dataDir);
  return { kind: "hit", value: { path } };
}

export function rpcDbSnapshotsList(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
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

export function rpcDbBackupsList(ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
  return { kind: "hit", value: listMigrationBackups(ctx.dataDir) };
}

export function rpcDbSnapshotsPrune(
  params: unknown,
  ctx: DiagnosticsRpcContext,
): DiagnosticsRpcOutcome {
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

export function rpcDbRestorePreview(
  params: unknown,
  ctx: DiagnosticsRpcContext,
): DiagnosticsRpcOutcome {
  const rec = asRecord(params);
  const path = typeof rec?.["path"] === "string" ? rec["path"].trim() : "";
  if (path === "") {
    throw new DiagnosticsRpcError(-32602, "Missing path");
  }
  const preview = previewRestore(requireDb(ctx), path);
  return { kind: "hit", value: preview };
}

export function rpcDbGetMeta(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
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

export function rpcDbSetMeta(params: unknown, ctx: DiagnosticsRpcContext): DiagnosticsRpcOutcome {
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
