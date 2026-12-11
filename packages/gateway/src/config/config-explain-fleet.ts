// `nimbus config explain`'s notes on `[[fleet.job]]` entries. Split out of `config-explain.ts`
// (Phase 8 S2a) so that file, over the 500-line cap, does not grow when a section loader is added.

import { type FleetJobChecker, resolveFleetJobs } from "./fleet-toml.ts";
import type { EffectiveSection, LayerRef } from "./layered-merge.ts";

const unquote = (s: string): string => s.replaceAll('"', "");

const layerLabel = (l: LayerRef): string => `${l.kind} "${l.id}"`;

/**
 * Which job a path narrows the fleet notes to: `undefined` for every job (no path, or
 * `fleet.job`), the job name for `fleet.job.<name>`, `null` for a path outside `fleet.job`.
 */
function fleetJobScope(path: string | undefined): string | undefined | null {
  if (path === undefined) return undefined;
  const wanted = unquote(path);
  if (wanted === "fleet.job") return undefined;
  if (!wanted.startsWith("fleet.job.")) return null;
  return wanted.slice("fleet.job.".length);
}

function disabledJobNote(name: string, replaces: readonly LayerRef[]): string {
  const head = `fleet job "${name}" is disabled (enabled = false); `;
  return replaces.length === 0
    ? `${head}it disables nothing`
    : `${head}it disables ${replaces.map(layerLabel).join(", ")}`;
}

/**
 * Notes on `[[fleet.job]]` entries: what a stub disables, what a job replaced, what was dropped.
 * Built from the loader's own `resolveFleetJobs`, so explain cannot disagree with what ran.
 * `path` narrows it to one job (`fleet.job.<name>`); `fleet.job` or no path covers every job.
 */
export function fleetJobNotes(
  sections: readonly EffectiveSection[],
  path: string | undefined,
  check: FleetJobChecker | undefined,
): string[] {
  const only = fleetJobScope(path);
  if (only === null) return [];
  const r = resolveFleetJobs(sections, check);
  const keep = (name: string | null): boolean => only === undefined || name === only;
  const notes: string[] = [];
  for (const d of r.disabled) {
    if (keep(d.name)) notes.push(disabledJobNote(d.name, d.origin.replaces));
  }
  for (const j of r.jobs) {
    const origin = r.origins.get(j.name);
    if (origin === undefined || origin.replaces.length === 0 || !keep(j.name)) continue;
    notes.push(
      `fleet job "${j.name}" from ${layerLabel(origin.layer)} replaces ${origin.replaces.map(layerLabel).join(", ")}`,
    );
  }
  for (const d of r.dropped) {
    if (keep(d.name)) notes.push(`fleet job "${d.name ?? "(unnamed)"}" is dropped: ${d.reason}`);
  }
  return notes;
}
