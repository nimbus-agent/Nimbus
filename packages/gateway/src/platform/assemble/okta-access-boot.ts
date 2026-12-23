// The Okta part of the access review (Phase 12 Wave 4, I74), built for the scheduler mesh. It registers only when
// `[access_review]` turns Okta on, never in a demo-rooted gateway (I41), and only while the org connector allowlist
// admits it (I22). Turning it on needs a restart; after that the section is read at every run.
import type { Database } from "bun:sqlite";
import { loadAccessReviewConfig } from "../../config/access-review-toml.ts";
import { readOktaAccess } from "../../okta-access/read.ts";
import { eraseOktaAccessForService, oktaAccessStore } from "../../okta-access/store.ts";
import {
  createOktaAccessSyncable,
  isOktaAccessRefusal,
  type OktaAccessSyncable,
} from "../../okta-access/sync.ts";
import { OKTA_ACCESS_SERVICE_ID } from "../../okta-access/types.ts";
import { createOktaAccessWatch, type OktaAccessWatch } from "../../okta-access/watch.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { showWithOutcome } from "../notifications/notifications-runtime.ts";
import type { PlatformPaths } from "../paths.ts";
import type { NotificationService } from "../types.ts";
import { liftOwnPause } from "./own-pause.ts";

type Notifications = Pick<NotificationService, "show" | "delivers">;

/** The one notification about people who do not use an application, over the stored rows and the section as it is now. */
export function oktaAccessWatchOf(
  db: Database,
  config: () => ReturnType<typeof loadAccessReviewConfig>,
  notifications: Notifications,
): OktaAccessWatch {
  return createOktaAccessWatch({
    state: () => readOktaAccess(db),
    rules: () => {
      const now = config();
      return now.kind === "ok" ? now.config : undefined;
    },
    notify: async (title, body) =>
      (await showWithOutcome(notifications, title, body)) === "delivered",
  });
}

/** Returns what gateway shutdown stops, or undefined when nothing was registered. */
export function registerOktaAccessSyncable(args: {
  readonly syncScheduler: Pick<SyncScheduler, "register">;
  readonly db: Database;
  readonly paths: Pick<PlatformPaths, "configDir" | "demo">;
  readonly isConnectorAllowed: (serviceId: string) => boolean;
  readonly notifications: Notifications;
}): Pick<OktaAccessSyncable, "stop"> | undefined {
  const { db, paths } = args;
  if (paths.demo === true || !args.isConnectorAllowed(OKTA_ACCESS_SERVICE_ID)) return undefined;
  const config = () => loadAccessReviewConfig(paths.configDir);
  const erase = () => eraseOktaAccessForService(db, OKTA_ACCESS_SERVICE_ID);
  const atBoot = config();
  if (atBoot.kind === "error") return undefined;
  if (!atBoot.config.okta) {
    // The owner turned it off: what was stored goes too.
    erase();
    return undefined;
  }
  const syncable = createOktaAccessSyncable({
    config,
    erase,
    watch: oktaAccessWatchOf(db, config, args.notifications),
    openStore: (signal) => oktaAccessStore(db, signal),
  });
  args.syncScheduler.register(syncable);
  liftOwnPause(db, OKTA_ACCESS_SERVICE_ID, isOktaAccessRefusal);
  return syncable;
}
