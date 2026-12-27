/** What an applied upgrade or downgrade writes to the extension row and the Vault. */

import type { Database } from "bun:sqlite";
import { type DependencySpec, publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import {
  selectExtensionInstallPath,
  setExtensionKind,
  setExtensionPublisherKeyFingerprint,
  updateExtensionRowVersion,
} from "../automation/extension-store.ts";
import { dbTransaction } from "../db/write.ts";
import { readIndexedUserVersion } from "../index/migrations/schema-refusal.ts";
import type { PerformUpgradeDeps } from "./auto-update-orchestrate.ts";
import type { AutoUpdateInitOpts } from "./auto-update-runtime-types.ts";
import { recordInstall } from "./dependency-store.ts";
import { listInstalledRows } from "./installed-manifest-rows.ts";
import { installedManifestKind } from "./manifest.ts";
import { writePublisherKeyFor } from "./publisher-keys.ts";
/** Stores an applied update's verifying key under its fingerprint and records it on the row. */
export async function recordVerifyingKey(
  opts: AutoUpdateInitOpts,
  extensionId: string,
  verified: VerifiedUpdateKey,
): Promise<void> {
  const fingerprint = await writePublisherKeyFor(opts.vault, verified.publisherId, verified.key);
  if (readIndexedUserVersion(opts.db) >= 76) {
    setExtensionPublisherKeyFingerprint(opts.db, extensionId, fingerprint);
  }
}

/** After a downgrade: the row's fingerprint is the restored manifest's declared key's. */
export function recordDeclaredFingerprint(db: Database, extensionId: string): void {
  if (readIndexedUserVersion(db) < 76) return;
  const row = listInstalledRows(db).find((r) => r.id === extensionId);
  const declared = row?.manifest.publisher?.key;
  setExtensionPublisherKeyFingerprint(
    db,
    extensionId,
    declared === undefined ? null : publisherKeyFingerprint(declared),
  );
}

/**
 * The key an update's manifest verified with at apply time, recorded once the swap succeeds, and
 * the dependencies that RE-VERIFIED manifest declares (what the apply checks the approved plan against).
 */
export type VerifiedUpdateKey = {
  publisherId: string;
  key: Uint8Array;
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined;
};

/**
 * One definition for the upgrade AND downgrade paths — it is the same row write either way. It
 * runs after the swap, so the manifest now installed says whether the row is a starter pack
 * (an update may turn an extension into a pack, or the reverse).
 * The edges, when given, are written in the SAME transaction: the row and its dependency graph
 * commit together or not at all.
 */
export function extensionRowVersionWriter(
  db: Database,
): PerformUpgradeDeps["dbUpdateExtensionRow"] {
  return (id, version, manifestHash, entryHash, treeDigest, edges) =>
    Promise.try(() => {
      const installPath = selectExtensionInstallPath(db, id);
      const kind = installPath === null ? null : installedManifestKind(installPath);
      const now = Date.now();
      dbTransaction(db, () => {
        updateExtensionRowVersion(db, id, version, manifestHash, entryHash, now, treeDigest);
        if (kind !== null) setExtensionKind(db, id, kind);
        for (const edge of edges ?? []) recordInstall(db, edge.id, edge.version, edge.deps, now);
      });
    });
}
