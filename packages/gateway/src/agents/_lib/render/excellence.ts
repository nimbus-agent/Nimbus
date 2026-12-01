import {
  doraMetricText,
  EXCELLENCE_SECTIONS,
  excellenceDisclosures,
  laneFailureText,
} from "../excellence-disclosures.ts";
import type { ChangeRow, ExcellenceBrief, FlagsSummary, IncidentRow } from "../excellence-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { assembleBrief } from "./_shared.ts";

function scopeLabel(b: ExcellenceBrief): string {
  if (b.query.service !== null) return `service ${b.query.service}`;
  if (b.query.team !== null) return `team ${b.query.team}`;
  return "all declared services";
}

function servicesSection(b: ExcellenceBrief): string[] {
  const rows = b.services.map((s) => {
    const owners = s.owners.map((o) => `${o.value} (${o.source})`).join(", ");
    const tag = s.declared ? "" : " (catalog only)";
    return `- ${s.id}${tag}${owners === "" ? "" : ` — ${owners}`}`;
  });
  return ["## Services", "", ...(rows.length === 0 ? ["_No services in scope._"] : rows), ""];
}

function changeLine(r: ChangeRow): string {
  if (r.kind === "quiet") return `${r.id} — no merged PRs or deploys recorded in the window`;
  if (r.kind === "not_measurable") return `${r.id} — change not measurable (${r.gaps.join(", ")})`;
  const prs =
    r.prs === null
      ? `merged PRs not measured (${r.prGap ?? "no data"})`
      : `${String(r.prs)} merged PRs`;
  const deploys =
    r.deploys === null
      ? `deploys not measured (${r.deployGap ?? "no data"})`
      : `${String(r.deploys)} deploys`;
  return `${r.id} — ${prs}, ${deploys}`;
}

function changeSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.change} — last ${String(b.query.windowDays)} days`, ""];
  if (!b.change.ok) return [...head, laneFailureText("change", b.change.reason), ""];
  const { rows, top } = b.change.value;
  const ranked = top.flatMap((id, i) => {
    const r = rows.find((x) => x.id === id);
    return r === undefined ? [] : [`${String(i + 1)}. ${changeLine(r)}`];
  });
  const rest = rows.filter((r) => !top.includes(r.id)).map((r) => `- ${changeLine(r)}`);
  const note =
    top.length < 3 && rows.length > 0
      ? [`_${String(top.length)} service(s) with recorded change._`]
      : [];
  return [...head, ...ranked, ...rest, ...note, ""];
}

function doraSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.dora}`, ""];
  if (!b.dora.ok) return [...head, laneFailureText("dora", b.dora.reason), ""];
  if (b.dora.value.length === 0) return [...head, "_No ranked service to measure._", ""];
  const body = b.dora.value.flatMap((s) => [
    `### ${s.id}`,
    ...s.metrics.map((m) => doraMetricText(m)),
    "",
  ]);
  return [...head, ...body];
}

function flagsLines(f: FlagsSummary): string[] {
  if (f.kind === "unbound") return ["no feature flags are bound to these services"];
  const judged = f.stale + f.fresh + f.notJudged;
  let head: string;
  if (judged === 0)
    head = `no judgeable flags (${String(f.archived)} archived, ${String(f.notApplicable)} not applicable)`;
  else if (f.stale === 0 && f.fresh === 0) head = `0 stale (all ${String(f.notJudged)} not judged)`;
  else
    head = `${String(f.stale)} stale, ${String(f.fresh)} fresh, ${String(f.notJudged)} not judged`;
  return [
    head,
    ...f.staleKeys.map((k) => `- stale: ${k}`),
    ...f.unsynced.map((p) => `${p} not synced`),
    ...f.unboundServices.map((s) => `${s} binds no feature flags`),
  ];
}

function flagsSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.flags}`, ""];
  if (!b.flags.ok) return [...head, laneFailureText("flags", b.flags.reason), ""];
  return [...head, ...flagsLines(b.flags.value), ""];
}

function incidentLine(r: IncidentRow): string {
  if (r.kind === "no_bindings") return `${r.id} — no incident bindings`;
  return `${r.id} — ${r.capped ? "200+" : String(r.open)} open`;
}

function incidentsSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.incidents}`, ""];
  if (!b.incidents.ok) return [...head, laneFailureText("incidents", b.incidents.reason), ""];
  return [...head, ...b.incidents.value.map((r) => `- ${incidentLine(r)}`), ""];
}

/**
 * `nimbus excellence` — how the services in scope are doing. A `#` title, so the preamble (the
 * lanes that could not be computed) is reachable by the I31 contract (see `renderOncall`).
 */
export function renderExcellence(brief: ExcellenceBrief, opts?: RenderOpts): string {
  const preamble = excellenceDisclosures(brief)
    .filter((d) => d.scope.kind === "preamble")
    .map((d) => d.line);
  const body = [
    ...(preamble.length > 0 ? ["", ...preamble, ""] : []),
    ...servicesSection(brief),
    ...changeSection(brief),
    ...doraSection(brief),
    ...flagsSection(brief),
    ...incidentsSection(brief),
  ].join("\n");
  return assembleBrief(`# Excellence · ${scopeLabel(brief)}`, [body], brief, opts);
}
