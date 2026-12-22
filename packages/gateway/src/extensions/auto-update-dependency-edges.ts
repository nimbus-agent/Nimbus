/**
 * The dependency graph across an update or a downgrade: what the new manifest may declare, the edges
 * a restored version gets, and the packages left needed by nothing.
 */

import type { Database } from "bun:sqlite";
import type { DependencySpec } from "@nimbus-dev/registry-format";
import { listExtensions } from "../automation/extension-store.ts";
import type { DependencyEdgeWrite } from "./auto-update-orchestrate.ts";
import type { AvailableUpdate, UpdatePlan } from "./auto-update-types.ts";
import { declaredDependencyEdges, forwardDeps } from "./dependency-store.ts";
import type { ResolvedDep } from "./dependency-types.ts";
import { rangesOf } from "./manifest-support.ts";
import { orphanedAfterEdgeChange } from "./orphaned-dependencies.ts";
import { currentSourceRegistry } from "./registry/builtin-registry.ts";
import { resolveDependencyRegistry } from "./registry/dependency-registry.ts";
import type { RegistryFetchDeps } from "./registry/registry-fetch.ts";

const byFirst = (
  [a]: readonly [string, ...unknown[]],
  [b]: readonly [string, ...unknown[]],
): number => (a < b ? -1 : Number(a > b));

/** A `dependsOn` map in one canonical form (sorted ids, every spec field explicit), for comparison. */
function canonicalDependsOn(
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined,
): string {
  return JSON.stringify(
    Object.entries(dependsOn ?? {})
      .map(
        ([id, spec]) =>
          [id, spec.range, spec.registry ?? null, spec.rootKeyFingerprint ?? null] as const,
      )
      .sort(byFirst),
  );
}

/**
 * Refused unless the manifest re-verified at apply declares exactly the dependencies the approved
 * plan was solved from (the cached specs the gate planned, and the plan root's own edges), so the
 * owner never approves one dependency set and gets another. Returns the root's new edges.
 */
export function assertPlanMatchesManifest(
  update: AvailableUpdate,
  plan: UpdatePlan,
  declared: Readonly<Record<string, DependencySpec>> | undefined,
): DependencyEdgeWrite {
  const root = plan.plan.nodes.find((n) => n.id === update.id && n.version === update.toVersion);
  const planned = JSON.stringify(
    (root?.deps ?? []).map((d) => [d.id, d.range] as const).sort(byFirst),
  );
  const manifest = JSON.stringify(Object.entries(rangesOf(declared)).sort(byFirst));
  if (
    root === undefined ||
    canonicalDependsOn(declared) !== canonicalDependsOn(update.dependsOn) ||
    planned !== manifest
  ) {
    throw new Error(
      `update_conflicts: the dependencies ${update.id}@${update.toVersion} declares are not the ones the approved plan was solved from`,
    );
  }
  return { id: root.id, version: root.version, deps: root.deps };
}

/**
 * The restored version's edges (amendment 10): each declared dependency's range, the version of it
 * installed now (`""` when absent), and the registry its declaration resolves to from the
 * extension's source registry — null when that registry, or the one the declaration names, no
 * longer resolves (is not added, or its root key changed). Resolved with the air gap off: recording a
 * name contacts nothing. A downgrade never fails over a registry name.
 */
export function restoredDependencyEdges(
  fetchDeps: RegistryFetchDeps,
  update: AvailableUpdate,
  dependsOn: Readonly<Record<string, DependencySpec>> | undefined,
): ResolvedDep[] {
  const parent = currentSourceRegistry(fetchDeps, update);
  // Naming an edge contacts nothing, so the air gap (which stops a fetch) does not apply here.
  const naming = { ...fetchDeps, enforceAirGap: () => false };
  const installed = new Map(listExtensions(fetchDeps.db).map((r) => [r.id, r.version] as const));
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

/**
 * The dependency-installed packages an update or a downgrade left needed by nothing: its dropped
 * dependencies (`before` minus the rewritten edges), walked after the edges were rewritten.
 * Reported, never removed; a walk that throws reports nothing and never fails the committed change.
 */
export function orphanedAfterEdgeRewrite(
  db: Database,
  id: string,
  before: readonly string[],
): string[] {
  try {
    const restored = new Set(forwardDeps(db, id).map((d) => d.id));
    return orphanedAfterEdgeChange(
      db,
      id,
      before.filter((depId) => !restored.has(depId)),
    );
  } catch {
    return [];
  }
}
