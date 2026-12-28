import type { ExtensionManifestForSolver, RegistryFetcher } from "../dependency-types.ts";

export function makeFetcher(
  registry: Record<string, Record<string, ExtensionManifestForSolver>>,
): RegistryFetcher {
  return {
    targetSource: () => null,
    listVersions: async (id) => {
      const versions = registry[id];
      if (!versions) throw new Error(`unknown_id:${id}`);
      return Object.keys(versions);
    },
    fetchManifest: async (id, version) => {
      const m = registry[id]?.[version];
      if (!m) throw new Error(`unknown_id_version:${id}@${version}`);
      return m;
    },
  };
}
