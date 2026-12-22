/**
 * What is installed under a continuity entry's extension id: nothing, bound and approved with the
 * legacy credential, bound with a missing or stale grant, or not the official copy. Reads only.
 */

import type { Database } from "bun:sqlite";
import { type ExtensionRow, listExtensions } from "../../automation/extension-store.ts";
import { readVerifiedManifest } from "../approve-run.ts";
import {
  bindingInputFor,
  type ContinuityEntry,
  findContinuityBinding,
} from "../continuity/continuity-table.ts";
import {
  resolveRunCredentials,
  serializeRunCredentials,
  sortedNames,
} from "../extension-credentials.ts";
import type { ExtensionManifest } from "../manifest.ts";
import { getRunGrant } from "../run-grant-store.ts";
import { sameSet } from "./migration-drift.ts";

/** An entry's extension id as installed now (replaces ruling B9). */
export type InstalledCheck =
  | { readonly kind: "absent" }
  | { readonly kind: "approved"; readonly row: ExtensionRow }
  | { readonly kind: "stale" }
  | { readonly kind: "unbound" };

export function createInstalledCheck(ctx: {
  readonly db: Database;
  readonly table: readonly ContinuityEntry[];
  /** The live tree digest of an install, or `null` when it cannot be computed. */
  readonly digestOrNull: (root: string) => string | null;
}): (entry: ContinuityEntry) => InstalledCheck {
  const { db, table, digestOrNull } = ctx;

  /**
   * Whether the run grant of an installed, bound extension still covers what is installed now (its
   * version and tree digest, as the sync registrar's staleness test, and the LIVE tree digest, as
   * the I43 pre-spawn verifier's) and maps every credential to this entry's LEGACY Vault key —
   * re-resolved exactly as that verifier does.
   */
  const grantCoversLegacy = (
    row: ExtensionRow,
    manifest: ExtensionManifest,
    binding: ContinuityEntry,
  ): boolean => {
    const grant = getRunGrant(db, row.id);
    if (
      grant?.version !== row.version ||
      grant.tree_digest !== row.tree_digest ||
      digestOrNull(row.install_path) !== grant.tree_digest
    ) {
      return false;
    }
    const credentials = resolveRunCredentials(manifest, grant.service_id, binding);
    const names = sortedNames(credentials);
    return (
      serializeRunCredentials(credentials) === grant.credentials_json &&
      sameSet(names, sortedNames(binding.credentials)) &&
      names.every((n) => credentials[n]?.vaultKey === binding.credentials[n])
    );
  };

  /**
   * What is installed under the entry's extension id. Bound means `findContinuityBinding` — the one
   * binding derivation, over the hash-checked installed manifest and the row's source fingerprint —
   * resolves to THIS entry; a manifest that no longer verifies cannot be bound.
   */
  const checkInstalled = (entry: ContinuityEntry): InstalledCheck => {
    const row = listExtensions(db).find((r) => r.id === entry.extensionId);
    if (row === undefined) return { kind: "absent" };
    let manifest: ExtensionManifest;
    try {
      manifest = readVerifiedManifest(row);
    } catch {
      return { kind: "unbound" };
    }
    const binding = findContinuityBinding(bindingInputFor(row, manifest), table);
    if (
      binding?.legacyServiceId !== entry.legacyServiceId ||
      binding.extensionId !== entry.extensionId
    ) {
      return { kind: "unbound" };
    }
    return grantCoversLegacy(row, manifest, binding)
      ? { kind: "approved", row }
      : { kind: "stale" };
  };

  return checkInstalled;
}
