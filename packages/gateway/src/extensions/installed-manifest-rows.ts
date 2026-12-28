/** The installed extensions as the update detector reads them: each row with its parsed manifest. */

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { listExtensions } from "../automation/extension-store.ts";
import type { InstalledExtensionRow } from "./auto-update.ts";
import { parseExtensionManifestJson, resolveExtensionManifestPath } from "./manifest.ts";
import { rangesOf } from "./manifest-support.ts";
export function listInstalledRows(db: Database): InstalledExtensionRow[] {
  const rows = listExtensions(db);
  const out: InstalledExtensionRow[] = [];
  for (const r of rows) {
    const mp = resolveExtensionManifestPath(r.install_path);
    if (mp === undefined) continue;
    try {
      const manifest = parseExtensionManifestJson(readFileSync(mp, "utf8"));
      out.push({
        id: r.id,
        version: r.version,
        install_path: r.install_path,
        enabled: r.enabled,
        ...(r.publisher_key_fingerprint != null && { keyFingerprint: r.publisher_key_fingerprint }),
        ...(r.source_registry != null &&
          r.source_root_fingerprint != null &&
          r.source_channel != null && {
            source: {
              registry: r.source_registry,
              rootFingerprint: r.source_root_fingerprint,
              channel: r.source_channel,
            },
          }),
        manifest: {
          id: manifest.id,
          version: manifest.version,
          ...(manifest.name !== undefined && { name: manifest.name }),
          updateChannel: manifest.updateChannel,
          ...(manifest.publisher !== undefined && { publisher: manifest.publisher }),
          ...(manifest.signature !== undefined && { signature: manifest.signature }),
          permissions: {
            network: [...manifest.permissions.network],
            filesystem: {
              read: [...manifest.permissions.filesystem.read],
              write: [...manifest.permissions.filesystem.write],
            },
          },
          ...(manifest.dependsOn !== undefined && {
            dependsOn: rangesOf(manifest.dependsOn),
          }),
          ...(manifest.requires !== undefined && {
            requires: { connectors: [...manifest.requires.connectors] },
          }),
        },
      });
    } catch {
      // Malformed manifest — skip silently; the hash-verify sweep will surface it.
    }
  }
  return out;
}
