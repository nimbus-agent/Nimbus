/** An installed extension's manifest, only if it is still the bytes that were installed. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExtensionRow } from "../automation/extension-store.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import {
  type ExtensionManifest,
  parseExtensionManifestJson,
  resolveExtensionManifestPath,
} from "./manifest.ts";
import { ExtensionRunGrantError } from "./run-grant-error.ts";
/**
 * Reads the manifest ONCE, hashes those exact bytes against the row's `manifest_hash`, and parses
 * the same bytes. `assertRunnable`'s strict verification read the file separately, so without this
 * a manifest swapped between the two reads would have its permissions granted unverified. Exported
 * for its test: through `approveExtensionRun` the strict check refuses a mismatch first, so this arm
 * is reachable only in that window.
 */
export function readVerifiedManifest(row: ExtensionRow): ExtensionManifest {
  const p = resolveExtensionManifestPath(row.install_path);
  if (p === undefined) {
    throw new ExtensionRunGrantError("ERR_EXTENSION_RUN_UNVERIFIED", `${row.id} has no manifest`);
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(p);
  } catch {
    throw new ExtensionRunGrantError(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id}'s manifest could not be read`,
    );
  }
  const hex = createHash("sha256").update(bytes).digest("hex");
  if (!sha256HexEqualConstantTime(hex, row.manifest_hash)) {
    throw new ExtensionRunGrantError(
      "ERR_EXTENSION_RUN_UNVERIFIED",
      `${row.id}'s manifest no longer matches what was installed; reinstall it`,
    );
  }
  return parseExtensionManifestJson(bytes.toString("utf8"));
}
