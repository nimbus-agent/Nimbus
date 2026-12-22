/** The startup pass over the dependency graph: backfill missing edges, then mark unmet ones. */

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { Logger } from "pino";
import semver from "semver";
import { forwardDeps, recordInstall } from "./dependency-store.ts";
import type { ResolvedDep } from "./dependency-types.ts";
import { preT2DisabledRegistry, signatureDisabledRegistry } from "./hard-disable.ts";
import { parseExtensionManifestJson, resolveExtensionManifestPath } from "./manifest.ts";
import { rangesOf } from "./manifest-support.ts";
import { missingDependencyRegistry } from "./missing-dependency-registry.ts";
export function backfillDependencyRowsBestEffort(
  db: Database,
  installed: ReadonlyMap<string, string>,
  installPathById: ReadonlyMap<string, string>,
  now: number,
  logger: Logger,
): void {
  for (const [id, version] of installed) {
    if (forwardDeps(db, id).length > 0) continue;
    const installPath = installPathById.get(id);
    if (installPath === undefined) continue;
    const manifestPath = resolveExtensionManifestPath(installPath);
    if (manifestPath === undefined) continue;
    try {
      const raw = readFileSync(manifestPath, "utf8");
      const parsed = parseExtensionManifestJson(raw);
      const dependsOn = rangesOf(parsed.dependsOn);
      if (Object.keys(dependsOn).length === 0) continue;
      const deps: ResolvedDep[] = Object.entries(dependsOn).map(([depId, range]) => ({
        id: depId,
        range,
        resolvedVersion: installed.get(depId) ?? "unknown",
        registry: null,
      }));
      recordInstall(db, id, version, deps, now);
    } catch (e) {
      logger.warn(
        { extensionId: id, error: e instanceof Error ? e.message : String(e) },
        "extensions: backfill failed (skipping)",
      );
    }
  }
}

type DependencyRow = { extension_id: string; depends_on_id: string; range: string };

/*
 * Classify one extension_dependency row: returns the registry mark to record —
 * dependency_missing when the dependency is unusable, dependency_unsatisfied
 * when the installed version is out of range — or null when satisfied. The
 * caller owns the registry mutation and the fixpoint loop.
 */
function evaluateDependencyRow(
  r: DependencyRow,
  installed: ReadonlyMap<string, string>,
  isUsable: (id: string) => boolean,
): Parameters<typeof missingDependencyRegistry.mark>[0] | null {
  if (!isUsable(r.depends_on_id)) {
    return {
      extensionId: r.extension_id,
      reason: "dependency_missing",
      missingDepId: r.depends_on_id,
      requiredRange: r.range,
    };
  }
  const depVersion = installed.get(r.depends_on_id);
  let satisfies = false;
  try {
    satisfies = depVersion !== undefined && semver.satisfies(depVersion, r.range);
  } catch {
    satisfies = false;
  }
  if (satisfies) {
    return null;
  }
  return {
    extensionId: r.extension_id,
    reason: "dependency_unsatisfied",
    missingDepId: r.depends_on_id,
    requiredRange: r.range,
    ...(depVersion === undefined ? {} : { observedVersion: depVersion }),
  };
}

export function completenessGuard(
  db: Database,
  installed: ReadonlyMap<string, string>,
  logger: Logger,
): void {
  missingDependencyRegistry.reset();

  const isUsable = (id: string): boolean => {
    if (!installed.has(id)) return false;
    if (signatureDisabledRegistry.has(id)) return false;
    if (preT2DisabledRegistry.has(id)) return false;
    if (missingDependencyRegistry.has(id)) return false;
    return true;
  };

  const rows = db
    .query("SELECT extension_id, depends_on_id, range FROM extension_dependency")
    .all() as Array<{ extension_id: string; depends_on_id: string; range: string }>;

  let changed = true;
  while (changed) {
    changed = false;
    for (const r of rows) {
      if (missingDependencyRegistry.has(r.extension_id)) continue;
      const mark = evaluateDependencyRow(r, installed, isUsable);
      if (mark !== null) {
        missingDependencyRegistry.mark(mark);
        changed = true;
      }
    }
  }

  if (missingDependencyRegistry.count() > 0) {
    logger.warn(
      { count: missingDependencyRegistry.count() },
      "extensions: dependency completeness guard found missing/unsatisfied dependencies",
    );
  }
}
