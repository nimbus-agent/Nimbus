// AWS's security services, built for the scheduler mesh. Each registers only when `[aws_security]` turns it on,
// never in a demo-rooted gateway (I41), and only while the org connector allowlist admits it (I22). Turning it on needs
// a restart; after that the section is read at every run.
import type { Database } from "bun:sqlite";
import { type AwsSecurityConfig, loadAwsSecurityConfig } from "../../config/aws-security-toml.ts";
import type { StrictConfig } from "../../config/strict-section.ts";
import {
  type AwsSecuritySource,
  isAwsSecurityRefusal,
} from "../../connectors/_lib/aws-security-run.ts";
import { GUARDDUTY_SERVICE_ID } from "../../connectors/guardduty/threat-mapping.ts";
import {
  closeUnwatched,
  createGuarddutySyncable,
  type GuarddutySyncable,
} from "../../connectors/guardduty-sync.ts";
import {
  HUB_FINDING_TYPE,
  SECURITY_HUB_SERVICE_ID,
} from "../../connectors/securityhub/hub-mapping.ts";
import {
  createSecurityHubSyncable,
  type SecurityHubSyncable,
} from "../../connectors/securityhub-sync.ts";
import { dbTransaction, type SyncOnly } from "../../db/write.ts";
import { replaceItemSetRows } from "../../index/item-set-store.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { clearSchedulerCursor } from "../../sync/scheduler-store.ts";
import { buildThreatSyncCapabilities } from "../../sync/threat-capabilities.ts";
import type { PlatformPaths } from "../paths.ts";
import { registerAccessSyncable } from "./access-boot.ts";
import { liftOwnPause } from "./own-pause.ts";

/**
 * GuardDuty is off, so nobody would notice any more when a threat ends: the open ones are closed as no longer watched.
 * The first run after it is switched on again opens those that still are.
 */
function closeEveryThreat(db: Database): void {
  const ctx = {
    ...buildThreatSyncCapabilities(db, GUARDDUTY_SERVICE_ID),
    upsertItem: (row: Parameters<typeof upsertIndexedItem>[1]) => upsertIndexedItem(db, row),
    writeBatch: <T>(fn: () => SyncOnly<T>): T => dbTransaction<T>(db, fn),
  };
  closeUnwatched({ ctx, nowMs: Date.now(), now: Date.now }, []);
}

type RegisterArgs = {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly isConnectorAllowed: (serviceId: string) => boolean;
};

type AwsSecurityService = {
  readonly id: string;
  readonly setting: AwsSecuritySource;
  readonly create: (deps: {
    readonly config: () => StrictConfig<AwsSecurityConfig>;
  }) => GuarddutySyncable | SecurityHubSyncable;
  /** What the index holds of a service nobody reads any more. */
  readonly forget: (db: Database) => void;
};

/** Returns what gateway shutdown stops, or undefined when it did not register. A mistake in the section forgets nothing. */
function registerService(
  { db, paths, syncScheduler, isConnectorAllowed }: RegisterArgs,
  { id, setting, create, forget }: AwsSecurityService,
): Pick<GuarddutySyncable, "stop"> | undefined {
  if (paths.demo === true) return undefined;
  const config = () => loadAwsSecurityConfig(paths.configDir);
  const atBoot = config();
  if (atBoot.kind === "error") return undefined;
  if (!atBoot.config[setting] || !isConnectorAllowed(id)) {
    forget(db);
    // Turned on again, the first run reads everything afresh.
    clearSchedulerCursor(db, id);
    return undefined;
  }
  const syncable = create({ config });
  syncScheduler.register(syncable);
  liftOwnPause(db, id, isAwsSecurityRefusal);
  return syncable;
}

export const registerGuarddutySyncable = (args: RegisterArgs) =>
  registerService(args, {
    id: GUARDDUTY_SERVICE_ID,
    setting: "guardduty",
    create: createGuarddutySyncable,
    forget: closeEveryThreat,
  });

export const registerSecurityHubSyncable = (args: RegisterArgs) =>
  registerService(args, {
    id: SECURITY_HUB_SERVICE_ID,
    setting: "security_hub",
    create: createSecurityHubSyncable,
    // Nobody would notice any more that one was repaired.
    forget: (db) => replaceItemSetRows(db, SECURITY_HUB_SERVICE_ID, HUB_FINDING_TYPE, []),
  });

/** The syncs that read AWS's own view of its security, each behind its own setting in nimbus.toml. */
export const registerAwsSecuritySyncables = (
  args: Parameters<typeof registerAccessSyncable>[0],
) => ({
  awsAccess: registerAccessSyncable(args),
  guardduty: registerGuarddutySyncable(args),
  securityHub: registerSecurityHubSyncable(args),
});

/** While no connector syncs. */
export const NO_AWS = { awsAccess: undefined, guardduty: undefined, securityHub: undefined };
