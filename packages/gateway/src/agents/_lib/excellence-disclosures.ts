// Phase 8 S6: the lines of the excellence brief a synthesis must not drop (I31) — the lanes that
// could not be computed, every recent-change row with a gap or that is not measurable, every DORA
// gap (beside a measured value too), flag providers not synced or matching no rows, services that bind
// no flags, and incident rows with no bindings or unsynced sources. One builder of the LINE TEXT,
// called by the renderer (which emits exactly these lines) and by `brief-contract.ts` (which requires
// them). Every section line starts with its service id, so one service's line cannot stand in for
// another's.

import type { Disclosure } from "./brief-disclosures.ts";
import type { ChangeRow, DoraMetricRow, ExcellenceBrief, IncidentRow } from "./excellence-types.ts";

export const EXCELLENCE_SECTIONS = {
  change: "Recent change",
  dora: "DORA",
  flags: "Flags",
  incidents: "Incidents",
} as const;

type LaneKey = "change" | "dora" | "flags" | "incidents";

const LANE_LABEL: Readonly<Record<LaneKey, string>> = {
  change: "recent change",
  dora: "DORA",
  flags: "flags",
  incidents: "incidents",
};

function num(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** `computeDoraMetrics`'s units, made readable. */
function valueText(value: number, unit: string): string {
  if (unit === "seconds_median") return `${num(value / 3600)} h median`;
  if (unit === "ratio") return `${num(value * 100)}%`;
  if (unit === "deploys_per_day") return `${num(value)} per day`;
  return `${num(value)} ${unit}`;
}

/** One DORA metric line, value and gap together (a measured value can carry a gap). */
export function doraMetricText(m: DoraMetricRow): string {
  if (m.value === null) return `${m.name}: not measured (${m.gap ?? "no data"})`;
  const v = `${m.name}: ${valueText(m.value, m.unit)}`;
  return m.gap === null ? v : `${v} (${m.gap})`;
}

export function doraLine(id: string, m: DoraMetricRow): string {
  return `${id} — ${doraMetricText(m)}`;
}

function half(what: string, v: number | null, gap: string | null): string {
  if (v === null) return `${what} not measured (${gap ?? "no data"})`;
  return gap === null ? `${String(v)} ${what}` : `${String(v)} ${what} (${gap})`;
}

/** One recent-change line; a count keeps its gap, and an unmeasured half is never 0. */
export function changeLine(r: ChangeRow): string {
  if (r.kind === "quiet") return `${r.id} — no merged PRs or deploys recorded in the window`;
  if (r.kind === "not_measurable") return `${r.id} — change not measurable (${r.gaps.join(", ")})`;
  return `${r.id} — ${half("merged PRs", r.prs, r.prGap)}, ${half("deploys", r.deploys, r.deployGap)}`;
}

export function incidentLine(r: IncidentRow): string {
  if (r.kind === "no_bindings") return `${r.id} — no incident bindings`;
  if (r.kind === "unsynced") return `${r.id} — ${r.sources.join(", ")} not synced`;
  const notSynced = (u: readonly string[]): string =>
    u.length === 0 ? "" : ` (${u.join(", ")} not synced)`;
  if (r.kind === "no_data") {
    return `${r.id} — no incident records yet (the incident engine has assembled none)${notSynced(r.unsynced)}`;
  }
  const unknown = r.unknown === 0 ? "" : `, ${String(r.unknown)} of unknown status`;
  const count = `${r.id} — ${r.capped ? "200+" : String(r.open)} open${unknown}`;
  return r.unsynced.length === 0 ? count : `${count} (${r.unsynced.join(", ")} not synced)`;
}

export function laneFailureText(lane: LaneKey, reason: string): string {
  return `${LANE_LABEL[lane]} could not be computed: ${reason}`;
}

function section(heading: string, text: string): Disclosure {
  return { scope: { kind: "section", heading }, line: text, anchors: [text] };
}

function changeDisclosures(b: ExcellenceBrief): Disclosure[] {
  if (!b.change.ok) return [];
  return b.change.value.rows
    .filter(
      (r) =>
        r.kind === "not_measurable" ||
        (r.kind === "active" && (r.prGap !== null || r.deployGap !== null)),
    )
    .map((r) => section(EXCELLENCE_SECTIONS.change, changeLine(r)));
}

function doraDisclosures(b: ExcellenceBrief): Disclosure[] {
  if (!b.dora.ok) return [];
  return b.dora.value.flatMap((s) =>
    s.metrics
      .filter((m) => m.gap !== null)
      .map((m) => section(EXCELLENCE_SECTIONS.dora, doraLine(s.id, m))),
  );
}

export const FLAGS_UNBOUND_LINE = "no feature flags are bound to these services";

function flagDisclosures(b: ExcellenceBrief): Disclosure[] {
  if (!b.flags.ok) return [];
  if (b.flags.value.kind === "unbound")
    return [section(EXCELLENCE_SECTIONS.flags, FLAGS_UNBOUND_LINE)];
  const f = b.flags.value;
  return [
    ...f.unsynced.map((p) => `${p} not synced`),
    ...f.zeroRows.map((p) => `0 bound ${p} flags indexed`),
    ...f.emptyBindings,
    ...f.unboundServices.map((s) => `${s} binds no feature flags`),
  ].map((t) => section(EXCELLENCE_SECTIONS.flags, t));
}

function incidentDisclosures(b: ExcellenceBrief): Disclosure[] {
  if (!b.incidents.ok) return [];
  return b.incidents.value
    .filter((r) => r.kind !== "count" || r.unsynced.length > 0 || r.capped || r.unknown > 0)
    .map((r) => section(EXCELLENCE_SECTIONS.incidents, incidentLine(r)));
}

export function excellenceDisclosures(b: ExcellenceBrief): readonly Disclosure[] {
  const out: Disclosure[] = [];
  for (const lane of ["change", "dora", "flags", "incidents"] as const) {
    const l = b[lane];
    if (!l.ok) {
      const text = laneFailureText(lane, l.reason);
      out.push({ scope: { kind: "preamble" }, line: `_${text}_`, anchors: [text] });
    }
  }
  return [
    ...out,
    ...changeDisclosures(b),
    ...doraDisclosures(b),
    ...flagDisclosures(b),
    ...incidentDisclosures(b),
  ];
}
