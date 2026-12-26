import {
  changeLine,
  doraLine,
  EXCELLENCE_SECTIONS,
  excellenceDisclosures,
  FLAGS_UNBOUND_LINE,
  incidentLine,
  laneSectionText,
  securityLine,
} from "../excellence-disclosures.ts";
import type { ExcellenceBrief, FlagsSummary } from "../excellence-types.ts";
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
    const ownerText = owners === "" ? "" : ` — ${owners}`;
    return `- ${s.id}${tag}${ownerText}`;
  });
  return ["## Services", "", ...(rows.length === 0 ? ["_No services in scope._"] : rows), ""];
}

function changeSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.change} — last ${String(b.query.windowDays)} days`, ""];
  if (!b.change.ok) return [...head, laneSectionText(b, "change", b.change.reason), ""];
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
  if (!b.dora.ok) return [...head, laneSectionText(b, "dora", b.dora.reason), ""];
  if (b.dora.value.length === 0) return [...head, "_No ranked service to measure._", ""];
  const body = b.dora.value.flatMap((s) => s.metrics.map((m) => `- ${doraLine(s.id, m)}`));
  return [...head, ...body, ""];
}

function flagsLines(f: FlagsSummary): string[] {
  if (f.kind === "unbound") return [FLAGS_UNBOUND_LINE];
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
    ...f.zeroRows.map((p) => `0 bound ${p} flags indexed`),
    ...f.emptyBindings,
    ...f.unboundServices.map((s) => `${s} binds no feature flags`),
  ];
}

function flagsSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.flags}`, ""];
  if (!b.flags.ok) return [...head, laneSectionText(b, "flags", b.flags.reason), ""];
  return [...head, ...flagsLines(b.flags.value), ""];
}

function incidentsSection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.incidents}`, ""];
  if (!b.incidents.ok) return [...head, laneSectionText(b, "incidents", b.incidents.reason), ""];
  return [...head, ...b.incidents.value.map((r) => `- ${incidentLine(r)}`), ""];
}

function securitySection(b: ExcellenceBrief): string[] {
  const head = [`## ${EXCELLENCE_SECTIONS.security}`, ""];
  if (!b.security.ok) return [...head, laneSectionText(b, "security", b.security.reason), ""];
  return [...head, ...b.security.value.map((r) => `- ${securityLine(r)}`), ""];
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
    ...securitySection(brief),
  ].join("\n");
  return assembleBrief(`# Excellence · ${scopeLabel(brief)}`, [body], brief, opts);
}
