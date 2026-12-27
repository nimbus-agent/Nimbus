/**
 * The start-up step for retired connectors (`retired-connectors.ts`). Every install has a
 * scheduler row for one, because every registered syncable got a row. An install that never used
 * it loses the two bookkeeping rows; any other keeps them, paused, with the reason.
 */
import type { Database } from "bun:sqlite";
import { dbRun, dbTransaction } from "../db/write.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { resumePendingRemovals } from "../ipc/connector-rpc-handlers/index.ts";
import {
  countItemsForService,
  deleteSchedulerStateRow,
  loadSchedulerState,
  setPaused,
} from "../sync/scheduler-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { perServiceOAuthVaultKey, provablyAbsent } from "./connector-vault.ts";
import { deleteConnectorHealthRow, getConnectorHealth, transitionHealth } from "./health.ts";
import {
  RETIRED_CONNECTOR_IDS,
  RETIRED_CONNECTOR_REASON,
  type RetiredConnectorId,
} from "./retired-connectors.ts";

async function retireOne(vault: NimbusVault, db: Database, id: RetiredConnectorId): Promise<void> {
  const row = loadSchedulerState(db, id);
  if (row === null) return;
  const key = perServiceOAuthVaultKey(id);
  const unused =
    countItemsForService(db, id) === 0 && (key === undefined || (await provablyAbsent(vault, key)));
  if (unused) {
    dbTransaction(db, () => {
      deleteSchedulerStateRow(db, id);
      deleteConnectorHealthRow(db, id);
    });
    return;
  }
  const reason = RETIRED_CONNECTOR_REASON[id];
  // Already said: one health history entry, not one per start.
  const health = getConnectorHealth(db, id);
  if (row.paused === 1 && health.lastError === reason && health.state !== "not_configured") return;
  setPaused(db, id, true);
  transitionHealth(db, id, { type: "paused", reason });
  // A `configured = 0` row reads `not_configured`, which editors hide. No `configured` event: it
  // would record a sign-in that never happened.
  dbRun(db, "UPDATE sync_state SET configured = 1 WHERE connector_id = ?", [id]);
}

/** Never throws: a failure leaves the rows as they are, and the next start tries again. */
export async function retireConnectors(vault: NimbusVault, db: Database): Promise<void> {
  // Each id's rows and key are its own; a failure is left for the next start.
  await Promise.allSettled(RETIRED_CONNECTOR_IDS.map((id) => retireOne(vault, db, id)));
}

/** Boot: finish removals a crash interrupted, then retire what is left. */
export async function resumeRemovalsAndRetire(
  vault: NimbusVault,
  localIndex: LocalIndex,
): Promise<void> {
  await resumePendingRemovals(vault, localIndex);
  await retireConnectors(vault, localIndex.getDatabase());
}
