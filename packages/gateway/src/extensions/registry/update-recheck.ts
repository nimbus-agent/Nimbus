/**
 * What stands between an approved update plan and the first staged byte: the plan must still be the
 * approved one, and each added package must still be what its registry signs and nothing blocks.
 */

import { publisherKeyFingerprint, type RegistryIndex } from "@nimbus-dev/registry-format";
import { sha256HexEqualConstantTime } from "../../util/timing-safe-compare.ts";
import type { UpdatePlan } from "../auto-update-types.ts";
import { assertNotBlocked } from "../trust/trust-blocks.ts";
import { currentSourceRegistry } from "./builtin-registry.ts";
import { dependencyFailurePhase, phasedError } from "./install-failures.ts";
import type { InstallFromRegistryDeps } from "./install-types.ts";
import { fetchVerifiedIndex, type RegistryFetchDeps } from "./registry-fetch.ts";

/**
 * Refused unless the plan installs exactly the packages the owner approved (`addedPackages`), no
 * more and no other version.
 */
export function assertPlanIsApproved(rootId: string, approved: UpdatePlan): void {
  const planned = approved.plan.nodes
    .filter((n) => n.newlyInstalled && n.id !== rootId)
    .map((n) => `${n.id}@${n.version}`)
    .sort((a, b) => a.localeCompare(b));
  const listed = approved.addedPackages
    .map((a) => `${a.id}@${a.version}`)
    .sort((a, b) => a.localeCompare(b));
  if (planned.join(",") !== listed.join(",")) {
    throw new Error(
      `update_conflicts: the plan installs ${planned.join(", ") || "nothing"} but the approval listed ${listed.join(", ") || "nothing"}`,
    );
  }
}

/**
 * Before anything is staged, each approved package is re-checked as it stands NOW: its registry is
 * still the one the owner added under the same root key (I44), nothing blocks it (I48), and that
 * registry's CURRENT signed index still lists exactly the verified manifest, package and key. A
 * version taken down or withdrawn since the approval is refused, never installed from memory.
 */
export async function recheckApprovedPackages(
  deps: InstallFromRegistryDeps,
  approved: UpdatePlan,
  signal: AbortSignal | undefined,
): Promise<void> {
  const fetchDeps: RegistryFetchDeps = { ...deps.fetch, db: deps.db };
  const verified = approved.addedPackages.map((a) => {
    const v = approved.resolver.verified(a.id, a.version);
    if (v === undefined) {
      throw new Error(
        `update_conflicts: ${a.id}@${a.version} has no verified manifest in the approved plan`,
      );
    }
    return v;
  });
  for (const v of verified) {
    try {
      assertNotBlocked(deps.db, {
        extensionId: v.id,
        version: v.version,
        publisherId: v.manifest.publisher?.id ?? null,
        keyFingerprint: publisherKeyFingerprint(v.publisherKey),
        source: { registry: v.reg.name, rootFingerprint: v.reg.rootFingerprint },
      });
    } catch (e) {
      throw phasedError("trust_blocked", e);
    }
  }
  const indexes = new Map<string, Promise<RegistryIndex>>();
  for (const v of verified) {
    const reg = currentSourceRegistry(fetchDeps, {
      sourceRegistry: v.reg.name,
      rootFingerprint: v.reg.rootFingerprint,
    });
    if (reg === undefined) {
      throw new Error(
        `source_registry_changed: registry "${v.reg.name}" of ${v.id} was removed or re-pinned since the update was approved`,
      );
    }
    const key = `${reg.name}#${reg.rootFingerprint}`;
    let read = indexes.get(key);
    if (read === undefined) {
      read = fetchVerifiedIndex(fetchDeps, reg, signal);
      indexes.set(key, read);
    }
    let index: RegistryIndex;
    try {
      index = await read; // NOSONAR S9382: one verified read per registry, in plan order
    } catch (e) {
      throw phasedError(dependencyFailurePhase(e), e);
    }
    const entry = index.extensions[v.id];
    const now = entry?.versions[v.version];
    if (
      entry === undefined ||
      now === undefined ||
      entry.publisher.key !== v.publisherKey ||
      entry.publisher.id !== v.manifest.publisher?.id ||
      !sha256HexEqualConstantTime(now.manifestSha256, v.vEntry.manifestSha256) ||
      !sha256HexEqualConstantTime(now.packageSha256, v.vEntry.packageSha256) ||
      now.package !== v.vEntry.package ||
      !sha256HexEqualConstantTime(now.entryHash, v.vEntry.entryHash)
    ) {
      throw new Error(
        `signature_failed: the index of ${reg.name} no longer lists the approved ${v.id}@${v.version}`,
      );
    }
  }
}
