import { dbTransaction } from "../db/write.ts";
import { previewIncidentErasure } from "../incident/incident-erasure.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { countSyncStateOfService, eraseServiceRows } from "../index/service-erasure.ts";
import { countPeopleOfServiceOnly } from "../people/prune.ts";
import { countBlameLinesForService } from "../security/blame-store.ts";
import { clearSchedulerCursor } from "../sync/scheduler-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";

export type DataDeletePreflight = {
  service: string;
  itemsToDelete: number;
  /** `item_history` rows of the service (Phase 10 IC1): they can outlive their deleted items, so count separately. */
  itemHistoryRowsToDelete: number;
  /** Incident records citing the service (any version), Phase 10 IC3: deleted with it. */
  incidentRecordsToDelete: number;
  /** Pushed briefs built from those records, or keyed by the service itself. */
  pushedBriefsToDelete: number;
  vecRowsToDelete: number;
  /** `git_blame_line` rows: the whole blame cache, for the blame and filesystem connectors only. */
  blameLinesToDelete: number;
  syncTokensToDelete: number;
  vaultEntriesToDelete: number;
  vaultKeys: string[];
  /** The people that only this service led to: they go with it. */
  peopleToDelete: number;
};

export type RunDataDeleteInput = {
  service: string;
  dryRun: boolean;
  vault: NimbusVault;
  index: LocalIndex;
};

export type RunDataDeleteResult = {
  preflight: DataDeletePreflight;
  deleted: boolean;
};

async function buildPreflight(input: RunDataDeleteInput): Promise<DataDeletePreflight> {
  const items = (
    input.index.rawDb
      .query(`SELECT COUNT(*) AS c FROM item WHERE service = ?`)
      .get(input.service) as { c: number }
  ).c;
  const historyRows = (
    input.index.rawDb
      .query(`SELECT COUNT(*) AS c FROM item_history WHERE service = ?`)
      .get(input.service) as { c: number }
  ).c;
  const incidents = previewIncidentErasure(input.index.rawDb, input.service);
  const vecRows = vecRowsForService(input.index, input.service);
  const vaultKeys = await input.vault.listKeys(`${input.service}.`);
  return {
    service: input.service,
    itemsToDelete: items,
    itemHistoryRowsToDelete: historyRows,
    incidentRecordsToDelete: incidents.recordsDeleted,
    pushedBriefsToDelete: incidents.pushedBriefsDeleted,
    vecRowsToDelete: vecRows,
    blameLinesToDelete: countBlameLinesForService(input.index.rawDb, input.service),
    syncTokensToDelete: countSyncStateOfService(input.index.rawDb, input.service),
    vaultEntriesToDelete: vaultKeys.length,
    vaultKeys,
    peopleToDelete: countPeopleOfServiceOnly(input.index.rawDb, input.service),
  };
}

function vecRowsForService(idx: LocalIndex, service: string): number {
  try {
    const row = idx.rawDb
      .query(
        `SELECT COUNT(*) AS c FROM vec_items_384
         WHERE rowid IN (SELECT rowid FROM item WHERE service = ?)`,
      )
      .get(service) as { c: number } | undefined;
    return row?.c ?? 0;
  } catch {
    return 0;
  }
}

export async function runDataDelete(input: RunDataDeleteInput): Promise<RunDataDeleteResult> {
  const preflight = await buildPreflight(input);
  if (input.dryRun) return { preflight, deleted: false };

  dbTransaction(input.index.rawDb, () => {
    eraseServiceRows(input.index.rawDb, input.service);
    // The connector stays registered. Its old position would make the next sync skip everything deleted here.
    clearSchedulerCursor(input.index.rawDb, input.service);
  });

  for (const key of preflight.vaultKeys) {
    await input.vault.delete(key); // NOSONAR S9382: the macOS vault's delete rewrites one shared key-index file (read-modify-write); concurrent deletes would lose index updates
  }

  return { preflight, deleted: true };
}
