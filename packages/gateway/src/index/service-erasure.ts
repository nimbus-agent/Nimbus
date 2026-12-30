/**
 * The one list of what the index holds about a service. Every way its data goes away erases through it:
 * `nimbus connector remove` and an extension's removal (`LocalIndex.removeConnectorIndexData`), and
 * `nimbus data delete` (`commands/data-delete.ts`). A store that keeps rows per service is added here, once
 * (static rule `service-erasure`; `service-erasure.test.ts` fails for a table that is not).
 */

import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";
import { eraseGraphNodesOfService } from "../graph/service-nodes.ts";
import { deleteCausesNamingService } from "../incident/cause-store.ts";
import { eraseIncidentDataForService } from "../incident/incident-erasure.ts";
import { eraseOwnershipGraph } from "../ownership/ownership-erasure.ts";
import { prunePeopleAfterServiceRemoval } from "../people/prune.ts";
import { deleteBlameLinesForService, writesBlameLines } from "../security/blame-store.ts";
import { deleteChatReadMarkersForService } from "./chat-read-marker-store.ts";
import { deleteAllItemsForService } from "./item-store.ts";
import { forgetPagesRead } from "./paging-read-store.ts";

/**
 * A service's own sync_state rows: its exact id plus `<service>-…` / `<service>:…` sub-keys. The separator is
 * required and the id is escaped (`_` is a LIKE wildcard), so erasing `github` leaves `github_actions` alone.
 */
const SYNC_STATE_OF_SERVICE = String.raw`(connector_id = ? OR connector_id LIKE ? ESCAPE '\' OR connector_id LIKE ? ESCAPE '\')`;

function syncStateParams(service: string): [string, string, string] {
  const escaped = service
    .replaceAll("\\", String.raw`\\`)
    .replaceAll("%", String.raw`\%`)
    .replaceAll("_", String.raw`\_`);
  return [service, `${escaped}-%`, `${escaped}:%`];
}

export function countSyncStateOfService(db: Database, service: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS c FROM sync_state WHERE ${SYNC_STATE_OF_SERVICE}`)
    .get(...syncStateParams(service)) as { c: number };
  return row.c;
}

/**
 * Erases the service's items and all that hangs on them, its read markers, incident records, blame lines and
 * sync state, and then the people no other service knows and the graph nodes that only it led to. One transaction:
 * all of it or nothing.
 * Its schedule, its call budget and its credentials are the caller's to keep or to delete.
 */
export function eraseServiceRows(db: Database, service: string): void {
  dbTransaction(db, () => {
    deleteCausesNamingService(db, service);
    deleteAllItemsForService(db, service);
    deleteChatReadMarkersForService(db, service);
    eraseIncidentDataForService(db, service);
    forgetPagesRead(db, service);
    deleteBlameLinesForService(db, service);
    if (writesBlameLines(service)) eraseOwnershipGraph(db);
    dbRun(db, `DELETE FROM sync_state WHERE ${SYNC_STATE_OF_SERVICE}`, syncStateParams(service));
    // Last, once nothing of the service points at them any more: the people, then what else it wrote in the graph.
    prunePeopleAfterServiceRemoval(db, service);
    eraseGraphNodesOfService(db, service);
  });
}
