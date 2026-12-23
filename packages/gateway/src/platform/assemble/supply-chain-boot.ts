// The supply-chain sync (Phase 12 Wave 4, I70), built for the scheduler mesh. It registers only when `[supply_chain]`
// lists a repository, never in a demo-rooted gateway (I41), and only while the org connector allowlist admits it (I22).
// The first repository needs a restart; after that the list is read at every run. A pause the sync's own readiness
// check recorded (a refused section, an emptied list) is lifted at boot, so the first run checks again.
import type { Database } from "bun:sqlite";
import { loadSupplyChainConfig } from "../../config/supply-chain-toml.ts";
import { githubHostFromVault } from "../../connectors/github-host.ts";
import { getConnectorHealth, transitionHealth } from "../../connectors/health.ts";
import { recordSyncEgress } from "../../egress/sync-egress.ts";
import { canVerifySignatures } from "../../sigstore/can-verify.ts";
import { eraseSupplyChainForService, supplyChainStore } from "../../supplychain/store.ts";
import {
  createSupplyChainSyncable,
  isSupplyChainRefusal,
  type SupplyChainSyncable,
} from "../../supplychain/sync.ts";
import { SUPPLY_CHAIN_SERVICE_ID } from "../../supplychain/types.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState, setPaused } from "../../sync/scheduler-store.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { PlatformPaths } from "../paths.ts";

function liftOwnPause(db: Database): void {
  if (loadSchedulerState(db, SUPPLY_CHAIN_SERVICE_ID)?.paused !== 1) return;
  if (!isSupplyChainRefusal(getConnectorHealth(db, SUPPLY_CHAIN_SERVICE_ID).lastError)) return;
  setPaused(db, SUPPLY_CHAIN_SERVICE_ID, false);
  transitionHealth(db, SUPPLY_CHAIN_SERVICE_ID, { type: "resumed" });
}

/** Returns what gateway shutdown stops, or undefined when nothing was registered. */
export function registerSupplyChainSyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly isConnectorAllowed: (serviceId: string) => boolean;
  readonly vault: NimbusVault;
}): Pick<SupplyChainSyncable, "stop"> | undefined {
  const { db, paths } = args;
  if (paths.demo === true || !args.isConnectorAllowed(SUPPLY_CHAIN_SERVICE_ID)) return undefined;
  const config = () => loadSupplyChainConfig(paths.configDir);
  const atBoot = config();
  if (atBoot.kind === "error") return undefined;
  if (atBoot.config.repos.length === 0) {
    // The owner took every repository out: what was stored about them goes too.
    eraseSupplyChainForService(db, SUPPLY_CHAIN_SERVICE_ID);
    return undefined;
  }
  const syncable = createSupplyChainSyncable({
    config,
    openStore: (signal) => supplyChainStore(db, signal),
    appendEvidenceEgress: (destination) => {
      recordSyncEgress(db, { destination, method: "supply_chain.evidence", now: Date.now() });
    },
    canVerifySignatures,
    githubHost: () => githubHostFromVault(args.vault),
  });
  args.syncScheduler.register(syncable);
  liftOwnPause(db);
  return syncable;
}
