import type { ConnectorServiceId } from "../connectors/connector-catalog.ts";
import { reloadGuardOwnDomains } from "../guard/guard-context.ts";
import { scheduleOwnAddressRefresh } from "../guard/own-address-refresh.ts";
import { recordOwnAddress } from "../guard/own-domains.ts";
import { observedContext, type ProgressHooks } from "./run-progress.ts";
import { buildSyncCapabilities } from "./sync-capabilities.ts";
import type { SyncContext, SyncRuntimeContext } from "./types.ts";

/** What one run adds to its service's context: an owner's history floor, and whether the owner forced it. */
export type RunExtras = {
  readonly historyFloorMs?: number | undefined;
  readonly forced?: boolean | undefined;
  /** Set for a sync run only, never for a targeted fetch. */
  readonly progress?: ProgressHooks | undefined;
};

/**
 * The ONE place a per-service context is built (`SyncScheduler.contextForService` is its only
 * caller, for `runJob` and `syncContextFor` alike), so they cannot diverge: a second builder that
 * forgot the capability binding would hand a syncable `undefined` capabilities, and because they
 * are `Partial` during the migration that fails silently at runtime rather than at compile time.
 */
export function buildServiceContext(
  ctx: SyncRuntimeContext,
  serviceId: string,
  depth: SyncContext["depth"],
  extras: RunExtras = {},
): SyncContext {
  const caps = buildSyncCapabilities(
    {
      vault: ctx.vault,
      db: ctx.db,
      depth,
      ...(ctx.resolveServiceId === undefined ? {} : { resolveServiceId: ctx.resolveServiceId }),
      ...(ctx.scheduleItemEmbedding === undefined
        ? {}
        : { scheduleItemEmbedding: ctx.scheduleItemEmbedding }),
      ...(ctx.configDir === undefined ? {} : { configDir: ctx.configDir }),
    },
    // serviceId is typed `string`, but every value here is a registry key (the `CONNECTOR_VAULT_SECRET_KEYS`
    // id space); an id outside it simply resolves no secrets, which is the fail-closed direction.
    serviceId as ConnectorServiceId,
  );
  const context: SyncContext = {
    ...ctx,
    ...caps,
    recordOwnAddress: (address, source) => {
      const added = recordOwnAddress(ctx.db, address, source);
      // A new own address changes who is customer data: reload it, then re-fingerprint the stored mail
      // sent from it (in the background, in pages), so the owner's own mail indexed before it was known
      // (the first sync after the upgrade) does not stay marked as a customer's.
      if (added) {
        reloadGuardOwnDomains(ctx.db);
        // Not awaited: the sync never waits on it; a failure is logged and marks the guard stale.
        void scheduleOwnAddressRefresh(ctx.db, address, (m) => ctx.logger.warn(m));
      }
      return added;
    },
    depth,
    ...(extras.historyFloorMs === undefined ? {} : { historyFloorMs: extras.historyFloorMs }),
    ...(extras.forced === true ? { forced: true } : {}),
  };
  return extras.progress === undefined ? context : observedContext(context, extras.progress);
}
