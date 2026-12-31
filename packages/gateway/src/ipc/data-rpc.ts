import { isAbsolute } from "node:path";
import { runDataDelete } from "../commands/data-delete.ts";
import { runDataExport } from "../commands/data-export.ts";
import { DataImportVersionError, runDataImport } from "../commands/data-import.ts";
import { normalizeConnectorServiceId } from "../connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { isGatewaySyncableServiceId } from "../connectors/gateway-syncable-ids.ts";
import { collectIndexMetrics } from "../db/metrics.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { countPeopleOfServiceOnly } from "../people/prune.ts";
import { countBlameLinesForService } from "../security/blame-store.ts";
import type { KdfParams } from "../util/argon2-kdf.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { UnreadableVaultLedger } from "../vault/unreadable-ledger.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";

export type DataRpcContext = {
  index: LocalIndex | undefined;
  vault: NimbusVault | undefined;
  platform: "win32" | "darwin" | "linux";
  nimbusVersion: string;
  schemaVersion?: number;
  kdfParams?: KdfParams;
  notify?: (method: string, params: Record<string, unknown>) => void;
  toolExecutor?: ToolExecutor;
  /** macOS Vault recovery: `data.export` names the keys it left out as unreadable (M7). */
  vaultLedger?: UnreadableVaultLedger;
  /** The gateway's data folder: a backup's index is snapshotted and restored there. */
  dataDir?: string;
  /**
   * Approvals waiting across every session. A staged index loads only at the next start, and a
   * restart rejects a waiting approval, so `data.import` reports this for the caller to decide.
   */
  pendingApprovals?: () => number;
};

export class DataRpcError extends Error {
  readonly rpcCode: number;
  readonly rpcData?: Record<string, unknown>;
  constructor(rpcCode: number, message: string, rpcData?: Record<string, unknown>) {
    super(message);
    this.name = "DataRpcError";
    this.rpcCode = rpcCode;
    if (rpcData !== undefined) {
      this.rpcData = rpcData;
    }
  }
}

function asRecord(params: unknown): Record<string, unknown> {
  if (params === null || typeof params !== "object") return {};
  return params as Record<string, unknown>;
}

function requireDeps(ctx: DataRpcContext): { index: LocalIndex; vault: NimbusVault } {
  if (ctx.index === undefined || ctx.vault === undefined) {
    throw new DataRpcError(-32603, "data RPC unavailable: index or vault not configured");
  }
  return { index: ctx.index, vault: ctx.vault };
}

async function handleDataExport(
  rec: Record<string, unknown>,
  ctx: DataRpcContext,
): Promise<unknown> {
  const output = rec["output"];
  const passphrase = rec["passphrase"];
  const includeIndex = rec["includeIndex"] === true;
  if (typeof output !== "string" || output === "")
    throw new DataRpcError(-32602, "Missing param: output");
  // A relative path would resolve against the gateway's own folder, not the caller's (v12.7.3).
  if (!isAbsolute(output)) throw new DataRpcError(-32602, "output must be an absolute path");
  if (typeof passphrase !== "string" || passphrase === "")
    throw new DataRpcError(-32602, "Missing param: passphrase");
  const executor = ctx.toolExecutor;
  if (executor === undefined) {
    throw new DataRpcError(-32603, "data.export requires a toolExecutor in context");
  }
  const gateResult = await executor.gate({
    type: "data.export",
    payload: { output, includeIndex },
  });
  if (gateResult !== "proceed") {
    return gateResult;
  }
  const { index, vault } = requireDeps(ctx);
  const ledger = ctx.vaultLedger;
  ctx.notify?.("data.exportProgress", { stage: "packing", bytesWritten: 0, totalBytes: 0 });
  const result = await runDataExport({
    output,
    passphrase,
    includeIndex,
    vault,
    index,
    platform: ctx.platform,
    nimbusVersion: ctx.nimbusVersion,
    schemaVersion: ctx.schemaVersion ?? CURRENT_SCHEMA_VERSION,
    ...(ctx.kdfParams === undefined ? {} : { kdfParams: ctx.kdfParams }),
    ...(ledger === undefined ? {} : { isUnreadable: (key: string) => ledger.has(key) }),
    ...(ctx.dataDir === undefined ? {} : { dataDir: ctx.dataDir }),
  });
  ctx.notify?.("data.exportCompleted", {
    path: result.outputPath,
    itemsExported: result.itemsExported,
  });
  return result;
}

async function handleDataImport(
  rec: Record<string, unknown>,
  ctx: DataRpcContext,
): Promise<unknown> {
  const { index, vault } = requireDeps(ctx);
  const bundlePath = rec["bundlePath"];
  const passphrase = rec["passphrase"];
  const recoverySeed = rec["recoverySeed"];
  if (typeof bundlePath !== "string" || bundlePath === "")
    throw new DataRpcError(-32602, "Missing param: bundlePath");
  if (!isAbsolute(bundlePath))
    throw new DataRpcError(-32602, "bundlePath must be an absolute path");
  const executor = ctx.toolExecutor;
  if (executor === undefined) {
    throw new DataRpcError(-32603, "data.import requires a toolExecutor in context");
  }
  // Asked before the bundle is opened. It names what opens the bundle, never the passphrase or seed.
  const gateResult = await executor.gate({
    type: "data.import",
    payload: {
      bundlePath,
      openedWith: typeof recoverySeed === "string" ? "recovery seed" : "passphrase",
      replaces: "stored credentials the backup also holds, and the index if the backup has one",
    },
  });
  if (gateResult !== "proceed") {
    return gateResult;
  }
  ctx.notify?.("data.importProgress", { stage: "unpacking", bytesRead: 0, totalBytes: 0 });
  try {
    const result = await runDataImport({
      bundlePath,
      ...(typeof passphrase === "string" ? { passphrase } : {}),
      ...(typeof recoverySeed === "string" ? { recoverySeed } : {}),
      vault,
      index,
      ...(ctx.dataDir === undefined ? {} : { dataDir: ctx.dataDir }),
    });
    ctx.notify?.("data.importCompleted", {
      credentialsRestored: result.credentialsRestored,
      indexRestorePending: result.indexRestorePending,
    });
    if (!result.indexRestorePending || ctx.pendingApprovals === undefined) return result;
    return { ...result, pendingApprovals: ctx.pendingApprovals() };
  } catch (err) {
    if (err instanceof DataImportVersionError) {
      throw new DataRpcError(-32010, err.message, {
        kind: "version_incompatible",
        archiveSchemaVersion: err.archiveSchemaVersion,
        currentSchemaVersion: err.currentSchemaVersion,
        relation: err.relation,
      });
    }
    throw err;
  }
}

/**
 * The stored id of the service a delete names. A connector may be spelled the way `connector` commands
 * accept it (`Google-Drive`). Any other name is taken as written and refused when nothing is stored
 * under it: a misspelled name must not read as a completed deletion. A retired connector, a user MCP
 * server or an extension still has its rows, so it stays deletable.
 */
async function resolveServiceToDelete(
  raw: string,
  deps: { index: LocalIndex; vault: NimbusVault },
): Promise<string> {
  const connector = normalizeConnectorServiceId(raw);
  if (connector !== null) return connector;
  const service = raw.trim();
  if (isGatewaySyncableServiceId(service)) return service;
  const { preflight } = await runDataDelete({ service, dryRun: true, ...deps });
  if (Object.values(preflight).some((v) => typeof v === "number" && v > 0)) return service;
  throw new DataRpcError(
    -32602,
    `Nothing deleted: no service is named "${service}" and nothing is stored under that name. See: nimbus connector list`,
  );
}

async function handleDataDelete(
  rec: Record<string, unknown>,
  ctx: DataRpcContext,
): Promise<unknown> {
  const { index, vault } = requireDeps(ctx);
  const named = rec["service"];
  const dryRun = rec["dryRun"] === true;
  if (typeof named !== "string" || named === "")
    throw new DataRpcError(-32602, "Missing param: service");
  const service = await resolveServiceToDelete(named, { index, vault });
  if (!dryRun) {
    const executor = ctx.toolExecutor;
    if (executor === undefined) {
      throw new DataRpcError(-32603, "data.delete requires a toolExecutor in context");
    }
    const gateResult = await executor.gate({
      type: "data.delete",
      payload: { service },
    });
    if (gateResult !== "proceed") {
      return gateResult;
    }
  }
  return runDataDelete({ service, dryRun, vault, index });
}

export type ExportPreflightResult = {
  lastExportAt: number | null;
  estimatedSizeBytes: number;
  itemCount: number;
};

export type DeletePreflightResult = {
  service: string;
  itemCount: number;
  embeddingCount: number;
  vaultKeyCount: number;
  /** `git_blame_line` rows a delete erases (only `blame` and `filesystem`; absent without an index). */
  blameLineCount?: number;
  /** The people no other service knows (absent without an index). */
  peopleCount?: number;
};

function handleGetExportPreflight(ctx: DataRpcContext): ExportPreflightResult {
  if (ctx.index === undefined) {
    return { lastExportAt: null, estimatedSizeBytes: 0, itemCount: 0 };
  }
  const db = ctx.index.getDatabase();
  const metrics = collectIndexMetrics(db);
  let lastExportAt: number | null = null;
  try {
    const row = db
      .query(
        "SELECT MAX(timestamp) AS ts FROM audit_log WHERE action_type = 'data.export' AND hitl_status = 'approved'",
      )
      .get() as { ts: number | null } | undefined;
    lastExportAt = row?.ts ?? null;
  } catch {
    // audit_log may not exist in older schemas — ignore
  }
  return {
    lastExportAt,
    estimatedSizeBytes: metrics.indexSizeBytes,
    itemCount: metrics.totalItems,
  };
}

function handleGetDeletePreflight(params: unknown, ctx: DataRpcContext): DeletePreflightResult {
  const p =
    params !== null && typeof params === "object" ? (params as Record<string, unknown>) : null;
  if (p === null || typeof p["service"] !== "string" || p["service"] === "") {
    throw new DataRpcError(-32602, "data.getDeletePreflight requires service:string");
  }
  const service = p["service"];
  if (ctx.index === undefined) {
    const serviceId = normalizeConnectorServiceId(service);
    const vaultKeyCount = serviceId === null ? 0 : CONNECTOR_VAULT_SECRET_KEYS[serviceId].length;
    return { service, itemCount: 0, embeddingCount: 0, vaultKeyCount };
  }
  const db = ctx.index.getDatabase();
  const metrics = collectIndexMetrics(db);
  const itemCount = metrics.itemCountByService[service] ?? 0;
  const embRow = db
    .query(
      "SELECT COUNT(DISTINCT ec.item_id) AS c FROM embedding_chunk ec JOIN item i ON ec.item_id = i.id WHERE i.service = ?",
    )
    .get(service) as { c: number } | undefined;
  const embeddingCount = embRow?.c ?? 0;
  const serviceId = normalizeConnectorServiceId(service);
  const vaultKeyCount = serviceId === null ? 0 : CONNECTOR_VAULT_SECRET_KEYS[serviceId].length;
  // The blame cache goes with `blame` and `filesystem` (the 12.7.3 dialog said "0 items" for 73k lines).
  const blameLineCount = countBlameLinesForService(db, service);
  const peopleCount = countPeopleOfServiceOnly(db, service);
  return { service, itemCount, embeddingCount, vaultKeyCount, blameLineCount, peopleCount };
}

export async function dispatchDataRpc(
  method: string,
  params: unknown,
  ctx: DataRpcContext,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<DataRpcContext>(method, params, ctx, {
    "data.export": (p, c) => handleDataExport(asRecord(p), c),
    "data.import": (p, c) => handleDataImport(asRecord(p), c),
    "data.delete": (p, c) => handleDataDelete(asRecord(p), c),
    "data.getExportPreflight": (_p, c) => handleGetExportPreflight(c),
    "data.getDeletePreflight": (p, c) => handleGetDeletePreflight(p, c),
  });
}
