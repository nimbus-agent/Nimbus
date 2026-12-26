// Phase 8 S6: the lines of the excellence brief a synthesis must not drop (I31) — the lanes that
// could not be computed, every recent-change row with a gap or that is not measurable, every DORA
// gap (beside a measured value too), flag providers not synced or matching no rows, services that bind
// no flags, incident rows with no bindings or unsynced sources, and security rows that are not a clean
// count (no repos, no scanner data, a repo without data, a shared repo). One builder of the LINE TEXT,
// called by the renderer (which emits exactly these lines) and by `brief-contract.ts` (which requires
// them). Every section line starts with its service id, so one service's line cannot stand in for
// another's.

import type { Disclosure } from "./brief-disclosures.ts";
import type {
  ChangeRow,
  DoraMetricRow,
  ExcellenceBrief,
  IncidentRow,
  SecurityLaneRow,
} from "./excellence-types.ts";

export const EXCELLENCE_SECTIONS = {
  change: "Recent change",
  dora: "DORA",
  flags: "Flags",
  incidents: "Incidents",
  security: "Security",
} as const;

type LaneKey = "change" | "dora" | "flags" | "incidents" | "security";

const LANE_LABEL: Readonly<Record<LaneKey, string>> = {
  change: "recent change",
  dora: "DORA",
  flags: "flags",
  incidents: "incidents",
  security: "security",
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

/** `2026-11-30`: the UTC day a finding was first seen. */
function day(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * One security line. A service with no scanner data or no forge repo says so, never 0; a count names
 * its repos without data and the other services sharing its repos.
 */
export function securityLine(r: SecurityLaneRow): string {
  if (r.kind === "no_repos")
    return `${r.id} — binds no forge repository, so no finding is attributed to it`;
  if (r.kind === "no_scanner_data") {
    return `${r.id} — no scanner data: no finding of any status on its repositories (the index cannot tell no scanner from a scanner that found nothing)`;
  }
  const parts = [`${r.id} — ${String(r.critical)} critical, ${String(r.high)} high open`];
  if (r.oldestCritical !== null) {
    parts.push(
      `oldest critical first seen ${day(r.oldestCritical.firstSeenMs)}: ${r.oldestCritical.label}`,
    );
  }
  if (r.uncoveredRepos.length > 0) parts.push(`no scanner data for ${r.uncoveredRepos.join(", ")}`);
  if (r.shared.length > 0) parts.push(`repository shared with ${r.shared.join(", ")}`);
  return parts.join("; ");
}

/**
 * The security lane's reason for every caller but the owner's local CLI (owner ruling X1). A deliberate
 * withholding, not a failure: it gets its own line, never `laneFailureText`'s "could not be computed".
 * Defined here (not in `excellence-security.ts`, which reaches `render.ts`) so the renderer can read it
 * without an import cycle.
 */
export const EXCELLENCE_SECURITY_REFUSAL =
  "security counts are shown only to the owner's local CLI";

/** The line a withheld security lane renders and discloses. */
export const SECURITY_WITHHELD_TEXT = `Security: withheld on this surface — ${EXCELLENCE_SECURITY_REFUSAL}.`;

/** A security lane that is not `ok`: the withheld line for the refusal, the failure text for anything else. */
export function securityLaneText(reason: string): string {
  return reason === EXCELLENCE_SECURITY_REFUSAL
    ? SECURITY_WITHHELD_TEXT
    : laneFailureText("security", reason);
}

export function laneFailureText(lane: LaneKey, reason: string): string {
  return failureText([lane], reason);
}

function failureText(lanes: readonly LaneKey[], reason: string): string {
  const names = lanes.map((l) => LANE_LABEL[l]);
  const last = names.at(-1) ?? "";
  const list = names.length < 2 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
  return `${list} could not be computed: ${reason}`;
}

const LANES = ["change", "dora", "flags", "incidents", "security"] as const;

/** What a section says when the line at the top of the brief already gives its reason. */
export const NOT_COMPUTED_SEE_TOP = "_Not computed; the reason is at the top._";

/** The lanes that could not be computed, grouped by reason; a withheld security lane is not one. */
function failedLanes(b: ExcellenceBrief): Map<string, LaneKey[]> {
  const byReason = new Map<string, LaneKey[]>();
  for (const lane of LANES) {
    const l = b[lane];
    if (l.ok || (lane === "security" && l.reason === EXCELLENCE_SECURITY_REFUSAL)) continue;
    byReason.set(l.reason, [...(byReason.get(l.reason) ?? []), lane]);
  }
  return byReason;
}

/** A failed lane's own section text: its reason, or a pointer when several lanes share that reason. */
export function laneSectionText(b: ExcellenceBrief, lane: LaneKey, reason: string): string {
  if ((failedLanes(b).get(reason)?.length ?? 0) > 1) return NOT_COMPUTED_SEE_TOP;
  return lane === "security" ? securityLaneText(reason) : laneFailureText(lane, reason);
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

function securityDisclosures(b: ExcellenceBrief): Disclosure[] {
  if (!b.security.ok) return [];
  return b.security.value
    .filter((r) => r.kind !== "counts" || r.uncoveredRepos.length > 0 || r.shared.length > 0)
    .map((r) => section(EXCELLENCE_SECTIONS.security, securityLine(r)));
}

export function excellenceDisclosures(b: ExcellenceBrief): readonly Disclosure[] {
  const top = [...failedLanes(b)].map(([reason, lanes]) => failureText(lanes, reason));
  if (!b.security.ok && b.security.reason === EXCELLENCE_SECURITY_REFUSAL) {
    top.push(SECURITY_WITHHELD_TEXT);
  }
  return [
    ...top.map(
      (text): Disclosure => ({ scope: { kind: "preamble" }, line: `_${text}_`, anchors: [text] }),
    ),
    ...changeDisclosures(b),
    ...doraDisclosures(b),
    ...flagDisclosures(b),
    ...incidentDisclosures(b),
    ...securityDisclosures(b),
  ];
}
