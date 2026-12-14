// `nimbus security <target>`: the ranked findings of one scope. `## Summary` is the only section a model
// may rewrite; every other section is built from the brief's data and reserved (I31), so a rewrite cannot
// drop a count, a finding or a coverage line. Briefs with several reserved sections of their own build
// their tail here instead of through `assembleBrief` (as `negotiate` does).

import type { FindingSeverity } from "../../../security/findings/normalize.ts";
import { sourceLabel } from "../../../security/findings/rank.ts";
import { securityDisclosures } from "../security-disclosures.ts";
import type { SecurityBrief, SecurityFindingLine, SecurityScope } from "../security-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { isoDay, plural, renderGaps, renderLatency, reserved } from "./_shared.ts";

export const SECURITY_TOP_HEADING = "## Top findings";
export const SECURITY_BY_SERVICE_HEADING = "## By service";
export const SECURITY_FIXABLE_HEADING = "## Fixable now";
export const SECURITY_UNATTRIBUTED_HEADING = "## Unattributed";
export const SECURITY_COVERAGE_HEADING = "## Coverage";

const SEVERITIES: readonly FindingSeverity[] = ["critical", "high", "medium", "low", "info"];

/** The scope's ids are hardened once, where the brief is built (`resolveSecurityScope`); not again here. */
function scopeLabel(scope: SecurityScope): string {
  switch (scope.kind) {
    case "all":
      return "all services";
    case "service":
      return `service ${scope.serviceId}`;
    case "team":
      return `team ${scope.team}`;
    case "repo":
      return `repo ${scope.repoUrn}`;
  }
}

function placement(f: SecurityFindingLine): string {
  if (f.sharedRepo) return `shared repo: ${f.services.join(", ")}`;
  return f.services.length === 0 ? "no service" : f.services.join(", ");
}

function ownership(f: SecurityFindingLine): string {
  const owners = f.owners.length === 0 ? "no owners recorded" : `owners ${f.owners.join(", ")}`;
  return f.fileOwner === null ? owners : `${owners} · file owner ${f.fileOwner}`;
}

/** `<n>. **<severity>** <title> — <repo> · <services> · owners <…>`, then the reason line beneath it. */
function findingLines(findings: readonly SecurityFindingLine[]): string[] {
  return findings.flatMap((f, i) => {
    const suppressed = f.status === "suppressed" ? " (suppressed)" : "";
    const repo = f.repoUrn ?? "no repo";
    return [
      `${String(i + 1)}. **${f.severity}** ${f.title}${suppressed} — ${repo} · ${placement(f)} · ${ownership(f)}`,
      `   ${f.reason}`,
    ];
  });
}

function summaryBlock(b: SecurityBrief): string {
  const unattributed = b.unattributed.count;
  const attributed = `${String(b.totalOpen)} open ${plural(b.totalOpen, "finding")}`;
  const inScope = b.byService.filter((s) => s.inScope).length;
  const services = `${String(inScope)} ${plural(inScope, "service")}`;
  const rest =
    unattributed === 0
      ? "none are unattributed (index-wide)."
      : `${String(unattributed)} more ${unattributed === 1 ? "is" : "are"} not attributed to any repo, index-wide (may include this target's).`;
  const lead = `Scope: ${scopeLabel(b.query.scope)}.`;
  return [
    "## Summary",
    "",
    `${lead} ${attributed} across ${services} (attributed to a repo); ${rest}`,
  ].join("\n");
}

function topBlock(b: SecurityBrief): string {
  if (b.top.length === 0)
    return [SECURITY_TOP_HEADING, "", "No open findings for this target."].join("\n");
  const shown =
    b.topTotal > b.top.length
      ? [
          `_Showing the top ${String(b.top.length)} of ${String(b.topTotal)} ranked findings (${String(b.totalOpen)} open)._`,
          "",
        ]
      : [];
  return [SECURITY_TOP_HEADING, "", ...shown, ...findingLines(b.top)].join("\n");
}

function byServiceBlock(b: SecurityBrief): string {
  const rows = b.byService.map((s) => {
    const counts = SEVERITIES.filter((sev) => s.counts[sev] > 0).map(
      (sev) => `${sev} ${String(s.counts[sev])}`,
    );
    const shared = s.inScope ? "" : " (shared repo)";
    return `- ${s.serviceId}${shared}: ${counts.join(", ")}`;
  });
  const body = rows.length === 0 ? ["No open findings are attributed to a service."] : rows;
  return [SECURITY_BY_SERVICE_HEADING, "", ...body].join("\n");
}

function fixableBlock(b: SecurityBrief): string {
  const body =
    b.fixableNow.count === 0
      ? ["No open finding has a fixed version."]
      : [
          ...(b.fixableNow.count > b.fixableNow.top.length
            ? [
                `_Showing ${String(b.fixableNow.top.length)} of ${String(b.fixableNow.count)} fixable findings._`,
                "",
              ]
            : []),
          ...findingLines(b.fixableNow.top),
        ];
  return [SECURITY_FIXABLE_HEADING, "", ...body].join("\n");
}

function unattributedBlock(b: SecurityBrief): string {
  const n = b.unattributed.count;
  const head =
    n === 0
      ? "No open findings are unattributed (index-wide)."
      : `${String(n)} open ${plural(n, "finding")} not attributed to any repo, index-wide (may include this target's).`;
  return [SECURITY_UNATTRIBUTED_HEADING, "", head, ...findingLines(b.unattributed.top)].join("\n");
}

function coverageBlock(b: SecurityBrief): string {
  const sources = b.coverage.sources.map((s) => {
    const label = sourceLabel(s.source);
    if (!s.connected) return `- ${label}: not connected`;
    return s.lastSyncMs === null
      ? `- ${label}: connected, never synced`
      : `- ${label}: connected, last synced ${isoDay(s.lastSyncMs)}`;
  });
  const repos = b.coverage.reposWithoutFindings.map(
    (r) => `- ${r}: no scanner findings in any state (a scanner that found nothing looks the same)`,
  );
  const filters = [
    ...(b.query.minSeverity === "info"
      ? []
      : [`- Only ${b.query.minSeverity} and above are shown.`]),
    ...(b.query.includeSuppressed ? ["- Suppressed findings are included."] : []),
  ];
  return [SECURITY_COVERAGE_HEADING, "", ...sources, ...repos, ...filters].join("\n");
}

/** The five reserved sections built from the brief's data; `## Gaps` follows through `renderGaps`. */
export function securityReservedBlocks(
  b: SecurityBrief,
): readonly { heading: string; markdown: string }[] {
  return [
    { heading: SECURITY_TOP_HEADING, markdown: topBlock(b) },
    { heading: SECURITY_BY_SERVICE_HEADING, markdown: byServiceBlock(b) },
    { heading: SECURITY_FIXABLE_HEADING, markdown: fixableBlock(b) },
    { heading: SECURITY_UNATTRIBUTED_HEADING, markdown: unattributedBlock(b) },
    { heading: SECURITY_COVERAGE_HEADING, markdown: coverageBlock(b) },
  ];
}

export function renderSecurity(brief: SecurityBrief, opts?: RenderOpts): string {
  const preamble = securityDisclosures(brief)
    .filter((d) => d.scope.kind === "preamble")
    .map((d) => d.line);
  const tail = [
    ...securityReservedBlocks(brief).map((blk) => reserved(blk.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts),
  ];
  return [
    `# Security · ${scopeLabel(brief.query.scope)}`,
    ...preamble,
    summaryBlock(brief),
    ...tail.map((s) => s.trim()),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
