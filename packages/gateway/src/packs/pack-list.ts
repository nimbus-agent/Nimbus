/** What is installed, available and suggested. Presentation only; nothing here writes. */

import { rolePackDigest } from "@nimbus-dev/registry-format";
import { normaliseAgentName } from "../catalog/agent-visibility.ts";
import { checkPackFragment, PACK_ID_RE } from "../config/pack-settable.ts";
import { type SourceMapEntry, sourceMapFromList } from "../sources/source-mapping.ts";
import { activeProfile, readRecord } from "./pack-active.ts";
import { checkPackFleetJobs } from "./pack-job-check.ts";
import type { PackDeps, PackListResult } from "./pack-types.ts";
export function listPacks(deps: PackDeps): PackListResult {
  const profile = activeProfile(deps.configDir);
  const read = deps.store.read(profile);
  const ids: string[] = [];
  // A skipped pack is still listed in `active.json` (the one "is it active" authority); only an
  // entry whose id was itself invalid (`#<n>`) has no id to show.
  for (const id of [...read.layers.map((l) => l.id), ...read.skipped.map((s) => s.packId)]) {
    if (PACK_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  }
  const installed = ids.map((id) => installedEntry(profile, id, deps));
  // With the installed list unreadable, nothing is known about what is installed, so nothing is
  // offered as available.
  const available = (read.listError === undefined ? [...deps.bundled.values()] : [])
    .filter((m) => !ids.includes(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name,
      version: m.version,
      description: m.description,
      roles: m.roles,
      suggestedConnectors: m.suggestedConnectors,
      visibleAgents: packVisibleAgents(m.defaults),
    }));
  return {
    profile,
    installed,
    available,
    skipped: read.skipped,
    ...(read.listError === undefined ? {} : { listError: read.listError }),
  };
}

function installedEntry(
  profile: string,
  id: string,
  deps: PackDeps,
): PackListResult["installed"][number] {
  const bundled = deps.bundled.get(id);
  const record = readRecord(profile, id, deps.store);
  if (record === undefined) {
    // Version unknown: for a bundled id that is "update available" (spec § 5.4).
    return {
      id,
      name: bundled?.name ?? id,
      version: "unknown",
      source: bundled === undefined ? "file" : "bundled",
      updateAvailable: bundled !== undefined,
      ...(bundled === undefined ? {} : { bundledVersion: bundled.version }),
      versionUnknown: true,
      visibleAgents: [],
      sourceMappings: [],
      roles: [],
      suggestedConnectors: [],
    };
  }
  const m = record.manifest;
  const newer =
    record.source.kind === "bundled" &&
    bundled !== undefined &&
    rolePackDigest(bundled) !== record.digest;
  return {
    id,
    name: m.name,
    version: m.version,
    source: record.source.kind,
    updateAvailable: newer,
    ...(newer ? { bundledVersion: bundled.version } : {}),
    visibleAgents: packVisibleAgents(m.defaults),
    sourceMappings: packSourceMappings(m.defaults),
    roles: m.roles,
    suggestedConnectors: m.suggestedConnectors,
  };
}

/**
 * The connectors the active profile's packs suggest, for onboarding and the connector screens: each
 * listed pack's installed record in `active.json` order, its suggestions in manifest order, first
 * occurrence wins. Presentation only. A pack whose record does not verify contributes nothing, and
 * an unreadable `active.json` yields `[]`, so a damaged store never fails the caller's read.
 */
export function activePackSuggestedConnectors(
  deps: Pick<PackDeps, "store" | "configDir">,
): readonly string[] {
  const profile = activeProfile(deps.configDir);
  const read = deps.store.read(profile);
  if (read.listError !== undefined) return [];
  const out: string[] = [];
  for (const layer of read.layers) {
    const record = readRecord(profile, layer.id, deps.store);
    for (const id of record?.manifest.suggestedConnectors ?? []) {
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

/** The agents a pack's defaults make visible: normalised, first occurrence wins, `[]` if invalid. */
export function packVisibleAgents(defaults: string): readonly string[] {
  const parsed = checkPackFragment(defaults, checkPackFleetJobs);
  if (!parsed.ok) return [];
  const out: string[] = [];
  for (const name of parsed.lists.get("agents.visible") ?? []) {
    const n = normaliseAgentName(name);
    if (!out.includes(n)) out.push(n);
  }
  return out;
}

/** The source types a pack's defaults add, in written order; `[]` if the defaults are invalid. */
export function packSourceMappings(defaults: string): readonly SourceMapEntry[] {
  const parsed = checkPackFragment(defaults, checkPackFleetJobs);
  if (!parsed.ok) return [];
  return [...sourceMapFromList(parsed.lists.get("sources.map"))].map(([serviceType, kind]) => ({
    serviceType,
    kind,
  }));
}
