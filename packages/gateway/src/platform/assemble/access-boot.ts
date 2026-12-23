// The AWS access review (Phase 12 Wave 4, I71), built for the scheduler mesh. It registers only when `[access_review]`
// turns AWS on, never in a demo-rooted gateway (I41), and only while the org connector allowlist admits it (I22).
// Turning it on needs a restart; after that the section is read at every run.
import type { Database } from "bun:sqlite";
import { readAccessState } from "../../access/read.ts";
import { accessStore, eraseAccessReviewForService } from "../../access/store.ts";
import {
  type AccessSyncable,
  createAccessSyncable,
  isAccessReviewRefusal,
} from "../../access/sync.ts";
import { ACCESS_SERVICE_ID } from "../../access/types.ts";
import { type AccessWatch, createAccessWatch } from "../../access/watch.ts";
import { loadAccessReviewConfig } from "../../config/access-review-toml.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { showWithOutcome } from "../notifications/notifications-runtime.ts";
import type { PlatformPaths } from "../paths.ts";
import type { NotificationService } from "../types.ts";
import { liftOwnPause } from "./own-pause.ts";

/** The one notification about newly unused permissions, over the stored rows and the section as it is now. */
export function accessWatchOf(
  db: Database,
  config: () => ReturnType<typeof loadAccessReviewConfig>,
  notifications: Pick<NotificationService, "show" | "delivers">,
): AccessWatch {
  return createAccessWatch({
    state: () => readAccessState(db),
    rules: () => {
      const now = config();
      return now.kind === "ok" ? now.config : undefined;
    },
    notify: async (title, body) =>
      (await showWithOutcome(notifications, title, body)) === "delivered",
  });
}

/** Returns what gateway shutdown stops, or undefined when nothing was registered. */
export function registerAccessSyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly isConnectorAllowed: (serviceId: string) => boolean;
  readonly notifications: Pick<NotificationService, "show" | "delivers">;
}): Pick<AccessSyncable, "stop"> | undefined {
  const { db, paths } = args;
  if (paths.demo === true || !args.isConnectorAllowed(ACCESS_SERVICE_ID)) return undefined;
  const config = () => loadAccessReviewConfig(paths.configDir);
  const atBoot = config();
  if (atBoot.kind === "error") return undefined;
  if (!atBoot.config.aws) {
    // The owner turned it off: what was stored goes too.
    eraseAccessReviewForService(db, ACCESS_SERVICE_ID);
    return undefined;
  }
  const syncable = createAccessSyncable({
    config,
    watch: accessWatchOf(db, config, args.notifications),
    openStore: (signal) => accessStore(db, signal),
  });
  args.syncScheduler.register(syncable);
  liftOwnPause(db, ACCESS_SERVICE_ID, isAccessReviewRefusal);
  return syncable;
}
