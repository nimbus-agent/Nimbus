// The ownership-graph refresher (S1 Local Brain), built for the scheduler mesh. Split out of
// `scheduler-mesh.ts` (Phase 8 S5b) so that file stays under the 500-line cap.

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";

import { loadNimbusFilesystemRootsFromConfigDir } from "../../config/filesystem-toml.ts";
import { loadNimbusOwnershipFromConfigDir } from "../../config/nimbus-toml.ts";
import { gitAwareRootPaths, loadRegisteredRoots } from "../../index/registered-roots-store.ts";
import { runOwnershipPass } from "../../ownership/ownership-pass.ts";
import {
  createOwnershipRefresher,
  type OwnershipRefresher,
} from "../../ownership/ownership-refresh.ts";
import { configuredForgeHosts } from "../../sync/fetch-host-boundary.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { PlatformPaths } from "../paths.ts";
import { loadServiceConfigsOrDegrade } from "./boot-misc.ts";

/**
 * Ownership graph (S1 Local Brain). Construction itself is gated on `[ownership].enabled`,
 * mirroring the decisions refresher in `scheduler-mesh.ts` — a disabled pass leaves `ownershipRefresher` unset
 * rather than idling. `runPass` re-reads BOTH the git-aware filesystem roots and the service
 * configs on every invocation, never captures them: `runOwnershipPass` clears every
 * `person --owns--> service` edge each pass and re-emits only what is reachable from
 * `opts.roots`, so a partial/stale root set would silently erase ownership for every
 * service the omitted roots would have bound (see that function's doc comment). Re-reading
 * per pass also means a `[[filesystem.roots]]` or service-config edit — or a fresh
 * `nimbus index add` — takes effect without a gateway restart.
 *
 * The root set MUST span BOTH sources: the `[[filesystem.roots]]` TOML blocks and the
 * CLI-registered roots in `registered-roots.json`. `registerFilesystemRootSyncables` runs
 * the blame indexer over the merged set, so `git_blame_line` holds rows for registered
 * roots too; passing the TOML roots alone would leave every path under a registered root
 * unowned AND erase, on every pass, the ownership of any service that root binds.
 */
export function createSchedulerOwnershipRefresher(
  paths: PlatformPaths,
  vault: NimbusVault,
  db: Database,
  syncLogger: Logger,
): OwnershipRefresher | undefined {
  const ownershipCfg = loadNimbusOwnershipFromConfigDir(paths.configDir);
  return ownershipCfg.enabled
    ? createOwnershipRefresher({
        debounceMs: ownershipCfg.debounceMs,
        runPass: async () => {
          // A GitHub Enterprise Server clone only becomes a `repo` entity (and so a forge
          // coordinate `resolve-file` can find) once its host is known; read fresh per pass.
          const extraForgeHosts = await configuredForgeHosts(vault);
          const roots = gitAwareRootPaths(
            loadNimbusFilesystemRootsFromConfigDir(paths.configDir),
            loadRegisteredRoots(paths.configDir),
          );
          const serviceRepoUrns = new Map<string, readonly string[]>();
          // M-1 (see `loadServiceConfigsOrDegrade`): the raw loader THROWS on any
          // malformed `[metrics.dora.*]`/`[ci.service.*]` block. Unwrapped, one typo
          // in an unrelated DORA section would abort every pass — taking file and
          // directory ownership, which need no service config at all, down with it.
          // Degrade to zero bindings instead: the service rollup is skipped, code
          // ownership still lands.
          for (const [serviceId, svc] of loadServiceConfigsOrDegrade(paths.configDir, syncLogger)) {
            serviceRepoUrns.set(
              serviceId,
              svc.repos.map((u) => `${u.provider}:${u.providerId}`),
            );
          }
          return runOwnershipPass(db, {
            nowMs: Date.now(),
            roots,
            config: ownershipCfg,
            serviceRepoUrns,
            extraForgeHosts,
          });
        },
        onError: (err) => {
          syncLogger.warn({ err }, "ownership derivation pass failed");
        },
      })
    : undefined;
}
