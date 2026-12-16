import type { ExtensionManifest } from "../../extensions/manifest.ts";

// The one builder behind every first-party sandbox manifest (`first-party-manifests.ts` and the
// `*-manifests.ts` files it spreads in).

export function baseManifest(
  id: string,
  permissions: ExtensionManifest["permissions"],
): ExtensionManifest {
  return {
    id,
    version: "1.0.0",
    permissions,
    updateChannel: "stable",
  };
}

/** A manifest that reaches only `network` and touches no files. */
export function networkOnlyManifest(id: string, network: string[]): ExtensionManifest {
  return baseManifest(id, { network, filesystem: { read: [], write: [] } });
}
