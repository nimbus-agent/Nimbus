// `nimbus posture <target>`. `## Summary` is the only section a model may rewrite; the rest is reserved (I31).

import type { FindingSeverity } from "../../../security/findings/normalize.ts";
import { POSTURE_SOURCE_LABELS, postureDisclosures } from "../posture-disclosures.ts";
import type { PostureBrief, PostureFactor, PostureLane, PostureLine } from "../posture-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { isoDay, plural, renderGaps, renderLatency, reserved } from "./_shared.ts";

export const POSTURE_TOP_HEADING = "## Top risks";
export const POSTURE_CLOUD_HEADING = "## Cloud";
export const POSTURE_RUNTIME_HEADING = "## Runtime";
export const POSTURE_IAC_HEADING = "## Infrastructure as code";
export const POSTURE_COVERAGE_HEADING = "## Coverage";

const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low", "info"];

function scopeLabel(b: PostureBrief): string {
  const { kind, name } = b.query.scope;
  if (name === null || kind === "all") return "everything indexed";
  if (kind === "account") return `cloud account ${name}`;
  return kind === "cluster" ? `cluster ${name}` : name;
}

/** What an empty list means. "No open risks" is said only when nothing kept a finding from being read. */
function emptyText(b: PostureBrief): string {
  const { minSeverity } = b.query;
  const level = minSeverity === "info" ? "" : ` at ${minSeverity} or above`;
  const below = b.belowSeverity === 0 ? "" : ` ${String(b.belowSeverity)} less severe not shown.`;
  if (postureDisclosures(b).length > 0) {
    return `Nothing found${level} in what could be read.${below}`;
  }
  const read = b.coverage.sources.map((s) => POSTURE_SOURCE_LABELS[s.source]).join(" and ");
  return `No open risks${level} in ${read}.${below}`;
}

const factor = (name: string, f: PostureFactor): string =>
  f.known ? `${name} ${String(f.value)} (${f.why})` : `${name} unknown (${f.why})`;

function riskLines(l: PostureLine, i: number): string[] {
  const factors = [
    factor("exploitability", l.exploitability),
    factor("blast radius", l.blastRadius),
    factor("criticality", l.criticality),
  ];
  return [
    `${String(i + 1)}. **${l.severity}** ${l.title} — ${l.resource} · ${l.place} · ${POSTURE_SOURCE_LABELS[l.source]} · ${l.id}`,
    `   score ${String(l.score)}: ${factors.join(" · ")}`,
  ];
}

function topBlock(b: PostureBrief): string {
  if (b.top.length === 0) return [POSTURE_TOP_HEADING, "", emptyText(b)].join("\n");
  const cut =
    b.total > b.top.length
      ? [`_Showing the top ${String(b.top.length)} of ${String(b.total)}._`, ""]
      : [];
  return [POSTURE_TOP_HEADING, "", ...cut, ...b.top.flatMap((l, i) => riskLines(l, i))].join("\n");
}

function laneBlock(b: PostureBrief, heading: string, lane: PostureLane, note?: string): string {
  const s = b.lanes[lane];
  const lines = [heading, ""];
  if (!s.covered) return [...lines, "Not looked at: this target does not cover it."].join("\n");
  if (note !== undefined) lines.push(note, "");
  if (s.total === 0) return [...lines, "Nothing found in what was read."].join("\n");
  const counts = SEVERITIES.filter((v) => s.bySeverity[v] > 0).map(
    (v) => `${v} ${String(s.bySeverity[v])}`,
  );
  return [
    ...lines,
    `${String(s.total)} open ${plural(s.total, "finding")}: ${counts.join(", ")}.`,
    "",
    ...s.topResources.map(
      (r) => `- ${r.resource}: ${String(r.count)} ${plural(r.count, "finding")}`,
    ),
  ].join("\n");
}

function coverageBlock(b: PostureBrief): string {
  const sources = b.coverage.sources.map((s) => {
    const when = s.lastSyncMs === null ? "never synced" : `last synced ${isoDay(s.lastSyncMs)}`;
    const facts = s.state === "ok" ? [when] : [s.state.replaceAll("_", " "), when];
    return `- ${POSTURE_SOURCE_LABELS[s.source]}: ${facts.join(", ")}`;
  });
  return [
    POSTURE_COVERAGE_HEADING,
    "",
    ...sources,
    ...b.coverage.reposWithoutFindings.map((r) => `- ${r}: no Trivy finding in any state`),
    ...(b.belowSeverity === 0
      ? []
      : [
          `- ${String(b.belowSeverity)} open ${plural(b.belowSeverity, "finding")} below ${b.query.minSeverity} not shown.`,
        ]),
    ...(b.coverage.sources.some((s) => s.source === "kubernetes")
      ? ["- Kubernetes: Deployments only."]
      : []),
    "- Dependency, code and secret findings are not here: `nimbus security <repo>` ranks them.",
  ].join("\n");
}

export function postureReservedBlocks(
  b: PostureBrief,
): readonly { heading: string; markdown: string }[] {
  return [
    { heading: POSTURE_TOP_HEADING, markdown: topBlock(b) },
    { heading: POSTURE_CLOUD_HEADING, markdown: laneBlock(b, POSTURE_CLOUD_HEADING, "cloud") },
    {
      heading: POSTURE_RUNTIME_HEADING,
      markdown: laneBlock(b, POSTURE_RUNTIME_HEADING, "runtime"),
    },
    {
      heading: POSTURE_IAC_HEADING,
      markdown: laneBlock(
        b,
        POSTURE_IAC_HEADING,
        "iac",
        "These are in the code that builds the target; that does not prove they are deployed.",
      ),
    },
    { heading: POSTURE_COVERAGE_HEADING, markdown: coverageBlock(b) },
  ];
}

function summaryBlock(b: PostureBrief): string {
  const { cloud, runtime, iac } = b.lanes;
  const text =
    b.total === 0
      ? emptyText(b)
      : `${String(b.total)} open ${plural(b.total, "risk")}: ${String(cloud.total)} cloud, ${String(runtime.total)} runtime, ${String(iac.total)} infrastructure as code.`;
  return ["## Summary", "", text].join("\n");
}

export function renderPosture(brief: PostureBrief, opts?: RenderOpts): string {
  return [
    `# Posture · ${scopeLabel(brief)}`,
    ...postureDisclosures(brief).map((d) => d.line),
    summaryBlock(brief),
    ...postureReservedBlocks(brief).map((blk) => reserved(blk.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts).trim(),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
