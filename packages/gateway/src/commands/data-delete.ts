import { eraseAccessReviewForService } from "../access/store.ts";
import { dbRun } from "../db/write.ts";
import { deleteCostLinesBySource } from "../finops/cost-line-store.ts";
import { deleteGuardRowsForItems } from "../guard/fingerprints.ts";
import { eraseIdentityEventsForService } from "../identity-events/store.ts";
import {
  eraseIncidentDataForService,
  previewIncidentErasure,
} from "../incident/incident-erasure.ts";
import { deleteChatReadMarkersForService } from "../index/chat-read-marker-store.ts";
import { deleteDepsWatchMarkersForService } from "../index/deps-watch-marker-delete.ts";
import { deleteItemHistoryForService } from "../index/item-history.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { deleteSchemaHistoryForService } from "../index/schema-history.ts";
import { eraseOktaAccessForService } from "../okta-access/store.ts";
import { countBlameLinesForService, deleteBlameLinesForService } from "../security/blame-store.ts";
import { deleteSecurityFindingsForService } from "../security/findings/finding-store.ts";
import { deleteRepoFilesForProvider } from "../servicecatalog/repo-file-store.ts";
import { eraseSupplyChainForService } from "../supplychain/store.ts";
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
  peopleUnlinked: number;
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

/**
 * A service's own sync_state rows: its exact id plus `<service>-…` / `<service>:…` sub-keys.
 *
 * This was a bare `LIKE '<service>%'`, which also matched every OTHER service whose id merely
 * starts with this one — deleting `github` wiped `github_actions`'s sync state (and `_` is itself
 * a LIKE wildcard). The separator is now required and the service id is escaped.
 */
const SYNC_STATE_FOR_SERVICE = String.raw`(connector_id = ? OR connector_id LIKE ? ESCAPE '\' OR connector_id LIKE ? ESCAPE '\')`;

function syncStateParams(service: string): [string, string, string] {
  const escaped = service
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("%", String.raw`\%`)
    .replaceAll("_", String.raw`\_`);
  return [service, `${escaped}-%`, `${escaped}:%`];
}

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
  const syncTokens = (
    input.index.rawDb
      .query(`SELECT COUNT(*) AS c FROM sync_state WHERE ${SYNC_STATE_FOR_SERVICE}`)
      .get(...syncStateParams(input.service)) as { c: number }
  ).c;
  const vaultKeys = await input.vault.listKeys(`${input.service}.`);
  return {
    service: input.service,
    itemsToDelete: items,
    itemHistoryRowsToDelete: historyRows,
    incidentRecordsToDelete: incidents.recordsDeleted,
    pushedBriefsToDelete: incidents.pushedBriefsDeleted,
    vecRowsToDelete: vecRows,
    blameLinesToDelete: countBlameLinesForService(input.index.rawDb, input.service),
    syncTokensToDelete: syncTokens,
    vaultEntriesToDelete: vaultKeys.length,
    vaultKeys,
    peopleUnlinked: 0,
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

  input.index.rawDb.transaction(() => {
    // Before the item delete: the findings are found through the service's item rows.
    deleteSecurityFindingsForService(input.index.rawDb, input.service);
    deleteDepsWatchMarkersForService(input.index.rawDb, input.service);
    const itemIds = (
      input.index.rawDb.query("SELECT id FROM item WHERE service = ?").all(input.service) as {
        id: string;
      }[]
    ).map((r) => r.id);
    deleteGuardRowsForItems(input.index.rawDb, itemIds);
    dbRun(input.index.rawDb, `DELETE FROM item WHERE service = ?`, [input.service]);
    // An owner erasure: the service's item-history change log goes with it (Phase 10 IC1).
    deleteItemHistoryForService(input.index.rawDb, input.service);
    deleteSchemaHistoryForService(input.index.rawDb, input.service);
    deleteChatReadMarkersForService(input.index.rawDb, input.service);
    deleteCostLinesBySource(input.index.rawDb, input.service);
    deleteRepoFilesForProvider(input.index.rawDb, input.service);
    eraseSupplyChainForService(input.index.rawDb, input.service);
    eraseAccessReviewForService(input.index.rawDb, input.service);
    eraseOktaAccessForService(input.index.rawDb, input.service);
    eraseIdentityEventsForService(input.index.rawDb, input.service);
    deleteBlameLinesForService(input.index.rawDb, input.service);
    eraseIncidentDataForService(input.index.rawDb, input.service);
    dbRun(
      input.index.rawDb,
      `DELETE FROM sync_state WHERE ${SYNC_STATE_FOR_SERVICE}`,
      syncStateParams(input.service),
    );
  })();

  for (const key of preflight.vaultKeys) {
    await input.vault.delete(key); // NOSONAR S9382: the macOS vault's delete rewrites one shared key-index file (read-modify-write); concurrent deletes would lose index updates
  }

  return { preflight, deleted: true };
}
