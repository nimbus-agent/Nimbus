/** Backup, restore and deletion of the data. */

import { invoke } from "@tauri-apps/api/core";
import { isRecord } from "../is-record";
import type {
  DataDeleteResult,
  DataExportResult,
  DataImportResult,
  DeletePreflightResult,
  ExportPreflightResult,
  ImportPick,
} from "../types";
import type { NimbusIpcClient } from "./client-types";
import { assertShape, parseError } from "./replies";

/** A gated `data.*` call answers `{ status: "rejected", reason }` in place of its result when it is declined. */
function throwIfDeclined(raw: unknown, what: string): void {
  if (!isRecord(raw) || raw.status !== "rejected") return;
  const why = typeof raw.reason === "string" ? raw.reason : "no reason given";
  throw new Error(`The ${what} was not approved: ${why}`);
}

export const dataMethods: Pick<
  NimbusIpcClient,
  | "dataGetExportPreflight"
  | "dataGetDeletePreflight"
  | "dataExport"
  | "pickImportBundle"
  | "dataImport"
  | "dataDelete"
> &
  ThisType<NimbusIpcClient> = {
  async dataGetExportPreflight() {
    const raw = await this.call<unknown>("data.getExportPreflight", {});
    return assertShape<ExportPreflightResult>(
      raw,
      "data.getExportPreflight",
      (r) =>
        (r.lastExportAt === null || typeof r.lastExportAt === "number") &&
        typeof r.estimatedSizeBytes === "number" &&
        typeof r.itemCount === "number",
    );
  },
  async dataGetDeletePreflight(args) {
    const raw = await this.call<unknown>("data.getDeletePreflight", { service: args.service });
    return assertShape<DeletePreflightResult>(
      raw,
      "data.getDeletePreflight",
      (r) =>
        typeof r.service === "string" &&
        typeof r.itemCount === "number" &&
        typeof r.embeddingCount === "number" &&
        typeof r.vaultKeyCount === "number",
    );
  },
  async dataExport(args) {
    const raw = await this.call<unknown>("data.export", {
      output: args.output,
      passphrase: args.passphrase,
      includeIndex: args.includeIndex,
    });
    throwIfDeclined(raw, "backup");
    const res = assertShape<DataExportResult>(
      raw,
      "data.export",
      (r) =>
        typeof r.outputPath === "string" &&
        typeof r.recoverySeed === "string" &&
        typeof r.recoverySeedGenerated === "boolean" &&
        typeof r.itemsExported === "number",
    );
    // An older gateway sends no `skippedUnreadable`; keep only its strings either way (#2348).
    const skipped: unknown = (raw as { skippedUnreadable?: unknown }).skippedUnreadable;
    return {
      ...res,
      skippedUnreadable: Array.isArray(skipped)
        ? skipped.filter((k): k is string => typeof k === "string")
        : [],
    };
  },
  async pickImportBundle() {
    const raw = await invoke<unknown>("data_import_pick").catch((e: unknown) => {
      throw parseError(e);
    });
    const isPick = (r: Record<string, unknown>) =>
      typeof r.token === "string" && typeof r.name === "string";
    return raw === null ? null : assertShape<ImportPick>(raw, "data_import_pick", isPick);
  },
  async dataImport({ token, passphrase, recoverySeed }) {
    // Not `rpc_call`: `data.import` is off the renderer's allowlist (I7); the shell resolves the
    // token to the path the owner chose and calls the gateway itself.
    const params = { token, ...(passphrase === undefined ? {} : { passphrase }) };
    const raw = await invoke<unknown>("data_import_run", {
      ...params,
      ...(recoverySeed === undefined ? {} : { recoverySeed }),
    }).catch((e: unknown) => {
      throw parseError(e);
    });
    throwIfDeclined(raw, "import");
    return assertShape<DataImportResult>(
      raw,
      "data.import",
      (r) => typeof r.credentialsRestored === "number" && typeof r.oauthEntriesFlagged === "number",
    );
  },
  async dataDelete(args) {
    const raw = await this.call<unknown>("data.delete", {
      service: args.service,
      dryRun: args.dryRun,
    });
    throwIfDeclined(raw, "deletion");
    return assertShape<DataDeleteResult>(
      raw,
      "data.delete",
      (r) =>
        typeof r.deleted === "boolean" &&
        isRecord(r.preflight) &&
        typeof r.preflight.service === "string" &&
        typeof r.preflight.itemsToDelete === "number" &&
        typeof r.preflight.vaultEntriesToDelete === "number",
    );
  },
};
