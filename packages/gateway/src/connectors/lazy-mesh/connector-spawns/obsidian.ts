// The Obsidian spawn: its read roots, its daily-note write grant and the order they are applied in.

import type { ExtensionManifest } from "../../../extensions/manifest.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { manifestForFirstParty } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import { obsidianDailyNoteGrant } from "../obsidian-daily-note-grant.ts";
import type { MeshSpawnContext } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import { claimOf, occupySlot } from "./slot-occupy.ts";

/**
 * The Obsidian spawn's manifest: the static base (`write: []`) plus the configured roots as READ
 * paths and `writePaths` as WRITE paths. `writePaths` is either nothing or exactly what
 * `obsidianDailyNoteGrant` prepared: today's daily-note FILE per vault (I15, B4b); exported so the
 * real-sandbox integration test confines
 * its probe with this same builder.
 */
export function obsidianSpawnManifest(
  roots: readonly string[],
  writePaths: readonly string[],
): ExtensionManifest {
  const obsidianBase = manifestForFirstParty("obsidian");
  return {
    ...obsidianBase,
    permissions: {
      ...obsidianBase.permissions,
      filesystem: {
        read: [...obsidianBase.permissions.filesystem.read, ...roots],
        write: [...obsidianBase.permissions.filesystem.write, ...writePaths],
      },
    },
    // Only with a grant, so a spawn without one is exactly the read-only spawn it always was.
    ...(writePaths.length === 0
      ? {}
      : { canonicalWritePaths: [...writePaths], canonicalWriteFiles: [...writePaths] }),
  };
}

/** The owner's approval covers the append right now. Absent or throwing: no (fail closed, logged). */
function obsidianWriteGrantApproved(ctx: MeshSpawnContext): boolean {
  const approved = ctx.obsidianWriteGrantEnabled;
  if (approved === undefined) return false;
  try {
    return approved() === true;
  } catch (err) {
    ctx.logger?.warn({ err }, "obsidian write grant: the approval could not be read; no write");
    return false;
  }
}

/**
 * The files this spawn may write: today's daily note (UTC) of each vault, prepared on the host by
 * `obsidianDailyNoteGrant`, behind the owner's approval; else nothing. With no approval nothing is
 * discovered or created, so the spawn is exactly the read-only one. `day` names the date the files
 * are for, so the mesh can restart the connector when the date changes.
 */
function obsidianWritePathsFor(
  ctx: MeshSpawnContext,
  roots: readonly string[],
): { readonly paths: readonly string[]; readonly day?: string } {
  const deps = ctx.obsidianWriteGrantDeps;
  if (deps === undefined || !obsidianWriteGrantApproved(ctx)) return { paths: [] };
  try {
    const grant = obsidianDailyNoteGrant(roots, deps);
    return { paths: grant.files, day: grant.day };
  } catch (err) {
    ctx.logger?.warn(
      { err },
      "obsidian write grant: the daily notes could not be prepared; no write",
    );
    return { paths: [] };
  }
}

async function startObsidianMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.obsidian;
  ctx.clearLazyIdle(slotKey);
  // A client granted yesterday's daily note is detached here, so this call spawns for today.
  ctx.obsidianRefreshStale?.();
  if (ctx.getLazyClient(slotKey) !== undefined) {
    ctx.scheduleLazyDisconnect(slotKey);
    return;
  }
  const vaultPaths = ctx.obsidianVaultPaths ?? [];
  if (vaultPaths.length === 0) {
    return;
  }
  const grant = obsidianWritePathsFor(ctx, vaultPaths);
  const writePaths = grant.paths;
  if (ctx.obsidianPreSpawn !== undefined) {
    try {
      // Windows: the profile's earlier ACEs are revoked BEFORE this spawn grants (fail closed).
      await ctx.obsidianPreSpawn({
        roots: vaultPaths,
        writePaths,
        ...(grant.day === undefined ? {} : { day: grant.day }),
      });
    } catch {
      return; // the hook logs; no client means no spawn
    }
    if (ctx.getLazyClient(slotKey) !== undefined) {
      ctx.scheduleLazyDisconnect(slotKey);
      return;
    }
  }
  const obsidianManifest = obsidianSpawnManifest(vaultPaths, writePaths);
  occupySlot(ctx, claimOf(ctx, slotKey), "obsidian", {
    obsidian: wrapServerSpec(
      {
        ...connectorSpawn("obsidian"),
        env: extensionProcessEnv({ OBSIDIAN_VAULT_PATHS_JSON: JSON.stringify(vaultPaths) }),
      },
      obsidianManifest,
      ctx.sandboxCwd,
    ),
  });
}

/**
 * Starts the Obsidian MCP when vault paths are configured, through the context's
 * `obsidianSerial` when it has one (so a restart's stop and revoke never interleave with a spawn
 * decision). `Promise.try` runs the body immediately and turns any throw from it into a rejection,
 * so callers still see one failure channel.
 */
export function ensureObsidianMcp(ctx: MeshSpawnContext): Promise<void> {
  const serial = ctx.obsidianSerial;
  if (serial === undefined) return Promise.try(() => startObsidianMcp(ctx));
  return serial(() => startObsidianMcp(ctx));
}
