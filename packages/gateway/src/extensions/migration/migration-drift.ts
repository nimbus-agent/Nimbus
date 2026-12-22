/** Whether a verified package is still what the baked continuity entry expects (spec § 7.3). */

import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import {
  type ExtensionRunGrantEnv,
  type ResolvedRunGrants,
  resolveExtensionRunGrants,
} from "../extension-run-grants.ts";
import type { ExtensionManifest } from "../manifest.ts";
import { displayNameOf } from "./migration-reasons.ts";

// ---- verification against the continuity table --------------------------------------------------

export function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = [...a].sort((p, q) => (p < q ? -1 : 1));
  const y = [...b].sort((p, q) => (p < q ? -1 : 1));
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function resolveGrantsOrNull(
  manifest: ExtensionManifest,
  root: string,
  env: ExtensionRunGrantEnv,
): ResolvedRunGrants | null {
  try {
    return resolveExtensionRunGrants(manifest.permissions, root, env);
  } catch {
    return null;
  }
}

/**
 * The first field in which the verified package differs from the baked continuity entry, or
 * `null`. Spec § 7.3: a migration only ever re-enables Nimbus-signed code with the same access the
 * owner already granted the built-in connector — never wider permissions or another credential.
 */
export function driftFrom(
  entry: ContinuityEntry,
  manifest: ExtensionManifest,
  publisherKey: string,
  rootFingerprint: string,
  root: string,
  env: ExtensionRunGrantEnv,
): string | null {
  if (manifest.id !== entry.extensionId) return "id";
  if (rootFingerprint !== entry.sourceRootFingerprint) return "sourceRootFingerprint";
  if (publisherKey !== entry.publisherKey || manifest.publisher?.key !== entry.publisherKey) {
    return "publisherKey";
  }
  const grants = resolveGrantsOrNull(manifest, root, env);
  if (grants === null) return "permissions";
  const expected = entry.expectedPermissions;
  if (
    !sameSet(
      grants.network,
      expected.network.map((h) => h.toLowerCase()),
    )
  ) {
    return "permissions.network";
  }
  if (!sameSet(grants.read, expected.read)) return "permissions.read";
  if (!sameSet(grants.write, expected.write)) return "permissions.write";
  if (!sameSet(Object.keys(manifest.credentials ?? {}), Object.keys(entry.credentials))) {
    return "credentials";
  }
  if (manifest.sync === undefined || !sameSet(manifest.sync.itemTypes, entry.itemTypes)) {
    return "sync.itemTypes";
  }
  return null;
}

export function driftError(entry: ContinuityEntry, field: string): string {
  return `the official ${displayNameOf(entry)} extension does not match what this release expects (${field} differs); nothing was staged`;
}
