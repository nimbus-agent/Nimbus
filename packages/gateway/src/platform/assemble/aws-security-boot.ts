// AWS's security services, built for the scheduler mesh. GuardDuty registers only when `[aws_security]` turns it on,
// never in a demo-rooted gateway (I41), and only while the org connector allowlist admits it (I22). Turning it on needs
// a restart; after that the section is read at every run.
import type { Database } from "bun:sqlite";
import { loadAwsSecurityConfig } from "../../config/aws-security-toml.ts";
import { GUARDDUTY_SERVICE_ID } from "../../connectors/guardduty/threat-mapping.ts";
import {
  createGuarddutySyncable,
  type GuarddutySyncable,
  isAwsSecurityRefusal,
} from "../../connectors/guardduty-sync.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { PlatformPaths } from "../paths.ts";
import { registerAccessSyncable } from "./access-boot.ts";
import { liftOwnPause } from "./own-pause.ts";

/** Returns what gateway shutdown stops, or undefined when nothing was registered. */
export function registerGuarddutySyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly isConnectorAllowed: (serviceId: string) => boolean;
}): Pick<GuarddutySyncable, "stop"> | undefined {
  const { db, paths } = args;
  if (paths.demo === true || !args.isConnectorAllowed(GUARDDUTY_SERVICE_ID)) return undefined;
  const config = () => loadAwsSecurityConfig(paths.configDir);
  const atBoot = config();
  if (atBoot.kind === "error" || !atBoot.config.guardduty) return undefined;
  const syncable = createGuarddutySyncable({ config });
  args.syncScheduler.register(syncable);
  liftOwnPause(db, GUARDDUTY_SERVICE_ID, isAwsSecurityRefusal);
  return syncable;
}

/** The syncs that read AWS's own view of its security, each behind its own section of nimbus.toml. */
export const registerAwsSecuritySyncables = (
  args: Parameters<typeof registerAccessSyncable>[0],
) => ({ awsAccess: registerAccessSyncable(args), guardduty: registerGuarddutySyncable(args) });
