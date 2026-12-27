/**
 * The startup pass's repair of an install area a crashed update left behind: promote the newest
 * previous version of a missing install (left disabled until `extension rehash`), and remove
 * directories no extension row lives under.
 */

import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DependencySpec } from "@nimbus-dev/registry-format";
import type { Logger } from "pino";
import {
  type ExtensionRow,
  setExtensionEnabled,
  setExtensionKind,
  touchExtensionVerifiedAt,
  updateExtensionRowVersion,
} from "../automation/extension-store.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { dbTransaction } from "../db/write.ts";
import { recordInstall } from "./dependency-store.ts";
import type { ResolvedDep } from "./dependency-types.ts";
import { recoveredPendingRehashRegistry } from "./hard-disable.ts";
import { installedManifestDependsOn, installedManifestKind } from "./manifest.ts";
import { namedDependencyEdges } from "./named-dependency-edges.ts";
import { computeExtensionPackageHashes } from "./package-hashes.ts";
import { getExtensionSource } from "./registry/registry-store.ts";
import { newestPrevVersion, prevVersionDir } from "./version-store.ts";

/**
 * A promoted version's edges, named as a downgrade names them, from the extension's recorded source
 * registry against the database and the built-in registry. Recovery never throws over a name.
 */
function promotedDependencyEdges(
  db: Database,
  id: string,
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined,
): ResolvedDep[] {
  const source = getExtensionSource(db, id);
  return namedDependencyEdges(
    { db },
    source === undefined
      ? undefined
      : { sourceRegistry: source.registry, rootFingerprint: source.rootFingerprint },
    dependsOn,
  );
}

function tryPromotePrevVersion(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  activePath: string,
  extensionsDir: string,
): boolean {
  const target = newestPrevVersion(extensionsDir, row.id);
  if (target === undefined) return false;
  try {
    // A slash id nests the install path, and its parent may not exist after a crash.
    mkdirSync(dirname(activePath), { recursive: true });
    renameSync(prevVersionDir(extensionsDir, row.id, target), activePath);
    // The row is made to DESCRIBE the bytes now on disk (version, measured hashes), but they are
    // not blessed: the tree digest stays NULL and the extension stays disabled until the owner
    // adopts them with `extension rehash`. Anything able to write the versions area could have
    // planted that tree, so recovery must not make it look healthy.
    const measured = computeExtensionPackageHashes(activePath);
    const kind = installedManifestKind(activePath);
    // The edges the promoted version declares, not the lost one's: what the lost version added is
    // no longer depended on by this row.
    const edges = promotedDependencyEdges(db, row.id, installedManifestDependsOn(activePath));
    // One transaction: an interruption must not leave a recovered row enabled with a NULL digest.
    dbTransaction(db, () => {
      updateExtensionRowVersion(db, row.id, target, measured.manifestHash, measured.entryHash, now);
      setExtensionKind(db, row.id, kind);
      setExtensionEnabled(db, row.id, false);
      recordInstall(db, row.id, target, edges, now);
    });
    recoveredPendingRehashRegistry.mark(row.id);
    try {
      appendAuditEntry(db, {
        actionType: "extension.autoUpdate.crash_recovered",
        hitlStatus: "not_required",
        actionJson: JSON.stringify({
          id: row.id,
          promoted_from: target,
          recovered_active: activePath,
          requires_rehash: true,
        }),
        timestamp: now,
      });
    } catch (e) {
      logger.warn(
        { extensionId: row.id, err: e instanceof Error ? e.message : String(e) },
        "extensions: crash-recovery audit append failed",
      );
    }
    logger.warn(
      { extensionId: row.id, promotedFrom: target },
      "extensions: auto-update crash-recovered — promoted previous version, left disabled pending `extension rehash`",
    );
    return true;
  } catch (e) {
    logger.error(
      { extensionId: row.id, target, err: e instanceof Error ? e.message : String(e) },
      "extensions: crash-recovery promote rename failed",
    );
    return false;
  }
}

export function maybeRecoverMissingActive(
  db: Database,
  logger: Logger,
  row: ExtensionRow,
  now: number,
  extensionsDir: string | undefined,
): boolean {
  const activePath = row.install_path;
  if (existsSync(activePath)) return true;

  // The versions area is a sibling of the extensions dir, and an id containing `/` nests the
  // install path deeper, so the dir cannot be derived from the row: without it, never guess.
  if (extensionsDir === undefined) {
    logger.warn(
      { extensionId: row.id },
      "extensions: crash recovery skipped — extensions dir not provided",
    );
  } else if (tryPromotePrevVersion(db, logger, row, now, activePath, extensionsDir)) {
    return true;
  }

  setExtensionEnabled(db, row.id, false);
  try {
    appendAuditEntry(db, {
      actionType: "extension.autoUpdate.crash_recovery_failed",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        id: row.id,
        reason: "auto_update_install_path_missing",
        install_path: activePath,
      }),
      timestamp: now,
    });
  } catch {
    /* best-effort audit */
  }
  touchExtensionVerifiedAt(db, row.id, now);
  return false;
}

export function sweepOrphanActiveDirsBestEffort(
  db: Database,
  extensionsRoot: string,
  logger: Logger,
): readonly string[] {
  const removed: string[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(extensionsRoot, { withFileTypes: true });
  } catch {
    return removed;
  }
  // A namespaced id (`acme/foo`) lives at `<root>/acme/foo`, so the top-level
  // directory is its first segment: keep every directory some row lives under.
  const liveTopLevel = new Set<string>();
  for (const r of db.query("SELECT id FROM extension").all() as { id: string }[]) {
    liveTopLevel.add(r.id.replaceAll("\\", "/").split("/")[0] ?? r.id);
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (liveTopLevel.has(id)) continue;
    try {
      rmSync(join(extensionsRoot, id), { recursive: true, force: true });
      removed.push(id);
      logger.warn(
        { orphanId: id },
        "extensions: removed orphan extension directory (no extension row)",
      );
    } catch {
      /* swallow */
    }
  }
  return removed;
}
