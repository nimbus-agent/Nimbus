/** Reads of the running profile's installed packs that install, preview and listing share. */

import { getLayeredConfig } from "../config/layered-config.ts";
import type { PackLayerStore } from "./pack-layer-store.ts";
import { type InstalledPackRecord, parsePackRecord } from "./pack-record.ts";
/** The profile every pack method acts on: the one the running layered reader pinned at boot. */
export function activeProfile(configDir: string): string {
  return getLayeredConfig(configDir).profile.name;
}

/** The active profile's parsed record for `id`; undefined when absent or it does not verify. */
export function readRecord(
  profile: string,
  id: string,
  store: PackLayerStore,
): InstalledPackRecord | undefined {
  const text = store.readPackRecord(profile, id);
  return text === undefined ? undefined : parsePackRecord(text);
}
