/**
 * The dependency edges of a version that is put in place without a solve (a downgrade's restored
 * version, a crash-recovered one). Both must name a dependency's registry the same way.
 */

import type { DependencySpec } from "@nimbus-dev/registry-format";
import { listExtensions } from "../automation/extension-store.ts";
import { declaredDependencyEdges } from "./dependency-store.ts";
import type { ResolvedDep } from "./dependency-types.ts";
import { currentSourceRegistry } from "./registry/builtin-registry.ts";
import { resolveDependencyRegistry } from "./registry/dependency-registry.ts";

/**
 * Each declared dependency's range, the version of it installed now (`""` when absent), and the
 * registry its declaration resolves to from `source` — null when that registry, or the one the
 * declaration names, no longer resolves (is not added, or its root key changed), or there is no
 * source. Resolved with the air gap off, since naming contacts nothing. Never throws over a name.
 */
export function namedDependencyEdges(
  registries: Parameters<typeof currentSourceRegistry>[0] &
    Omit<Parameters<typeof resolveDependencyRegistry>[0], "enforceAirGap">,
  source: Parameters<typeof currentSourceRegistry>[1] | undefined,
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined,
): ResolvedDep[] {
  const parent = source === undefined ? undefined : currentSourceRegistry(registries, source);
  // Naming an edge contacts nothing, so the air gap (which stops a fetch) does not apply here.
  const naming = { ...registries, enforceAirGap: () => false };
  const installed = new Map(listExtensions(registries.db).map((r) => [r.id, r.version] as const));
  return declaredDependencyEdges(
    dependsOn,
    (depId) => installed.get(depId),
    (depId, spec) => {
      if (parent === undefined) return null;
      try {
        return resolveDependencyRegistry(naming, parent, depId, spec).name;
      } catch {
        return null;
      }
    },
  );
}
