// `nimbus deps update`: what each open dependency-bot PR changes for you, and its risk score (U9). `## Verdict` is the
// ONE section a model may rewrite (a local model only, U0); `## Pull requests`, `## Verdict facts` and `## Gaps` are
// built from the brief's data and reserved (I31), so a rewrite cannot drop a file, a finding, a factor or a gap. Every
// untrusted string is hardened once through `deps-text.ts`.

import { depsUpdateDisclosures } from "../deps-disclosures.ts";
import { DEPS_RISK_ALERT, DEPS_RISK_WEIGHTS } from "../deps-score.ts";
import type { DepsPrAssessment, DepsScopeSummary, DepsUpdateBrief } from "../deps-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { plural, renderGaps, renderLatency, reserved } from "./_shared.ts";
import { depsPlain, depsTitleLink } from "./deps-text.ts";
import { bumpLines, ciText, scoreText } from "./deps-update-sections.ts";

export const DEPS_VERDICT_HEADING = "## Verdict";
export const DEPS_PULL_REQUESTS_HEADING = "## Pull requests";
export const DEPS_VERDICT_FACTS_HEADING = "## Verdict facts";

const REPOS_SHOWN = 10;

const prRef = (p: DepsPrAssessment): string => `${depsPlain(p.repo, 80)}#${String(p.number)}`;
const prs = (n: number): string => `${String(n)} ${plural(n, "PR")}`;

function scopeLabel(s: DepsScopeSummary): string {
  const parts = [
    ...(s.pkg === null ? [] : [`package ${depsPlain(s.pkg, 120)}`]),
    ...(s.service === null ? [] : [`service ${depsPlain(s.service, 64)}`]),
  ];
  return parts.length === 0 ? "every indexed repository" : parts.join(", ");
}

/** The scope's repositories: data, not a disclosure (the cap and the counts are in the anchored lines). */
function reposLine(s: DepsScopeSummary): string {
  if (s.repos.length === 0) return "";
  const shown = s.repos.slice(0, REPOS_SHOWN).map((r) => depsPlain(r, 80));
  const more =
    s.repos.length > REPOS_SHOWN ? ` and ${String(s.repos.length - REPOS_SHOWN)} more` : "";
  return `_Repositories: ${shown.join(", ")}${more}._`;
}

/**
 * The brief's title and repositories line. Data outside the reserved sections, so `brief-contract.ts` requires both
 * verbatim in a rewrite: a model may not restate the scope the brief covers.
 */
export function depsUpdateHeadLines(b: Pick<DepsUpdateBrief, "scope">): readonly string[] {
  return [`# Dependency updates · ${scopeLabel(b.scope)}`, reposLine(b.scope)].filter(
    (s) => s !== "",
  );
}

// ---- ## Verdict (the one rewritable section) ----

/**
 * "Highest risk: <PR> (<score>)…" over the PRs with bumps (a lock-file maintenance PR has none to score). A PR whose
 * score is unknown is counted as such, never as low.
 */
function verdictText(b: DepsUpdateBrief): string {
  if (b.prs.length === 0) return "No open dependency-bot PR matched.";
  const withBumps = b.prs.filter((p) => p.kind === "bumps");
  if (withBumps.length === 0) {
    return `${prs(b.prs.length)} matched, all lock-file maintenance: there is no bump to score.`;
  }
  const scored: { pr: DepsPrAssessment; score: number }[] = [];
  for (const p of withBumps) if (p.score !== null) scored.push({ pr: p, score: p.score });
  const unknown = withBumps.length - scored.length;
  const unknownText =
    unknown === 0 ? "" : ` ${prs(unknown)} could not be scored: too little is known.`;
  // Stable: on a tie the PR listed first (the most recently changed) wins.
  const top = [...scored].sort((x, y) => y.score - x.score)[0];
  if (top === undefined) {
    return `None of the ${prs(withBumps.length)} with bumps could be scored: too little is known. The facts below say what is missing.`;
  }
  const alert = scored.filter((s) => s.score >= DEPS_RISK_ALERT).length;
  const alertText = `${String(alert)} of ${prs(withBumps.length)} with bumps at or above ${DEPS_RISK_ALERT.toFixed(2)}.`;
  const title = depsPlain(top.pr.title, 120);
  return `Highest risk: ${prRef(top.pr)} ${title} (${top.score.toFixed(2)}). ${alertText}${unknownText}`;
}

function verdictBlock(b: DepsUpdateBrief): string {
  return [DEPS_VERDICT_HEADING, "", verdictText(b)].join("\n");
}

// ---- ## Pull requests ----

function prCiText(p: DepsPrAssessment): string {
  if (!p.reached) return "CI not read (time budget)";
  return p.ci === null ? "CI not known (head commit unknown)" : `CI ${ciText(p.ci)}`;
}

function prHead(p: DepsPrAssessment): string {
  const bot = p.bot === null ? "" : ` · ${depsPlain(p.bot, 40)}`;
  const counts: string[] = [];
  if (p.bumpsFilteredOut > 0) counts.push(`${String(p.bumpsFilteredOut)} other bumps not in scope`);
  if (p.bumpsNotAssessed > 0) counts.push(`${String(p.bumpsNotAssessed)} not assessed`);
  const tail = counts.length === 0 ? "" : ` · ${counts.join(", ")}`;
  return `- ${prRef(p)} ${depsTitleLink(p.title, p.url)}${bot} · ${prCiText(p)} · ${scoreText(p.score)}${tail}`;
}

function prLines(p: DepsPrAssessment): string[] {
  if (p.kind === "maintenance")
    return [prHead(p), "  - Lock-file maintenance: no per-bump sections."];
  return [prHead(p), ...p.bumps.flatMap((b) => bumpLines(b, p.repo))];
}

function pullRequestsBlock(b: DepsUpdateBrief): string {
  const body = b.prs.length === 0 ? ["No open dependency-bot PR matched."] : b.prs.flatMap(prLines);
  return [DEPS_PULL_REQUESTS_HEADING, "", ...body].join("\n");
}

// ---- ## Verdict facts ----

function factLines(p: DepsPrAssessment): string[] {
  const head = `- ${prRef(p)}: ${scoreText(p.score)} (the highest known score of its ${String(p.bumps.length)} assessed ${plural(p.bumps.length, "bump")})`;
  const bumps = p.bumps.flatMap((b) => {
    const relief = b.risk.fixRelief ? " · fix relief applied" : "";
    return [
      `  - ${depsPlain(b.bump.package, 120)}: ${scoreText(b.risk.score)} · known weight ${b.risk.knownWeight.toFixed(2)}${relief}`,
      ...b.risk.factors.map((f) => {
        const value = f.value === null ? "unknown" : f.value.toFixed(2);
        return `    - ${f.id} (weight ${DEPS_RISK_WEIGHTS[f.id].toFixed(2)}): ${value}, ${f.evidence}`;
      }),
    ];
  });
  return [head, ...bumps];
}

function verdictFactsBlock(b: DepsUpdateBrief): string {
  const scored = b.prs.filter((p) => p.kind === "bumps" && p.bumps.length > 0);
  const body =
    scored.length === 0
      ? ["No bump was assessed, so nothing was scored."]
      : scored.flatMap(factLines);
  return [DEPS_VERDICT_FACTS_HEADING, "", ...body].join("\n");
}

/** The reserved blocks built from the brief's data; `## Gaps` follows through `renderGaps`. */
export function depsUpdateReservedBlocks(
  b: DepsUpdateBrief,
): readonly { heading: string; markdown: string }[] {
  return [
    { heading: DEPS_PULL_REQUESTS_HEADING, markdown: pullRequestsBlock(b) },
    { heading: DEPS_VERDICT_FACTS_HEADING, markdown: verdictFactsBlock(b) },
  ];
}

export function renderDepsUpdate(brief: DepsUpdateBrief, opts?: RenderOpts): string {
  const preamble = depsUpdateDisclosures(brief)
    .filter((d) => d.scope.kind === "preamble")
    .map((d) => d.line);
  const tail = [
    ...depsUpdateReservedBlocks(brief).map((blk) => reserved(blk.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts),
  ];
  return [
    ...depsUpdateHeadLines(brief),
    ...preamble,
    verdictBlock(brief),
    ...tail.map((s) => s.trim()),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
