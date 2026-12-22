/**
 * The one entry point of `nimbus deps update`'s data (Phase 12 slice 7, U6–U8, U12): scope → per PR, per bump,
 * sections 1–5 from the index → section 6 from the upstream reader (one batch, after every index read) → the score.
 *
 * Budget (U12): the caller passes an absolute deadline on an injected clock. The clock is read before each PR and each
 * bump; what is not reached is listed in Gaps (`budget`) and the result is still returned. The upstream reader gets
 * whatever is left and applies its own per-read deadline (U4). This module makes no network call itself: the upstream
 * step is an injected function (the handler binds it to `readUpstreamIssues` and the deps-read slot).
 */

import type { Database } from "bun:sqlite";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";

import { type DepsPrScan, type DepsReaders, sqlDepsReaders } from "./deps-queries.ts";
import { memoDepsReaders } from "./deps-readers-memo.ts";
import { prScore, scoreBump } from "./deps-score.ts";
import {
  bumpMatchesPkg,
  depsGap,
  findingGaps,
  fixesSection,
  importsSection,
  prSubject,
  selectDepsScope,
  targetSection,
} from "./deps-sections.ts";
import { historySection, type IncidentCache, prCiSection } from "./deps-sections-history.ts";
import {
  DEPS_BUMP_CAP,
  DEPS_GAP_REASONS,
  type DepsBump,
  type DepsBumpAssessment,
  type DepsGap,
  type DepsPrAssessment,
  type DepsPrRow,
  type DepsUpdateResult,
} from "./deps-types.ts";
import {
  DEPS_UPSTREAM_GAPS,
  type DepsUpstreamOutcome,
  type DepsUpstreamRequest,
} from "./deps-upstream.ts";
import { bumpJump } from "./deps-version.ts";

export interface DepsAssembleOptions {
  /** `<pkg>`: only PRs with a bump of this package, and only those bumps. */
  readonly pkg?: string;
  /** `--service <id>`: only PRs on that service's repos. Unknown → `{ ok: false }` before any work. */
  readonly service?: string;
  /** `[security.project_repos]` (`loadDepsProjectRepos`); `{}` with no config dir. */
  readonly projectRepos: Readonly<Record<string, string>>;
  readonly nowMs: () => number;
  /** When the index is read (the brief's `generatedAt`, epoch ms): a past bump's incident window still open then is not known clear. */
  readonly readAtMs: number;
  /** Absolute end of the invocation's budget, on the {@link nowMs} clock. */
  readonly deadlineMs: number;
  /**
   * Section 6: one call with every assessed bump's request, in order; returns one outcome per request. Absent →
   * every bump's section 6 is the reader's `unavailable` gap.
   */
  readonly upstream?: (
    requests: readonly DepsUpstreamRequest[],
  ) => Promise<readonly DepsUpstreamOutcome[]>;
}

/** A bump's sections before the upstream step and the score. */
type Draft = Omit<DepsBumpAssessment, "upstream" | "risk"> & {
  readonly incidentsKnown: boolean;
};

type PrDraft = Omit<DepsPrAssessment, "bumps" | "score"> & { readonly drafts: readonly Draft[] };

interface Run {
  readonly readers: DepsReaders;
  readonly opts: DepsAssembleOptions;
  readonly gaps: DepsGap[];
  readonly incidents: IncidentCache;
  merged?: DepsPrScan;
}

const expired = (o: DepsAssembleOptions): boolean => o.nowMs() >= o.deadlineMs;

function mergedOf(run: Run): DepsPrScan {
  if (run.merged === undefined) {
    const scan = run.readers.mergedBotPrs();
    if (scan.truncated) run.gaps.push(depsGap("history_scan_cap"));
    run.merged = scan;
  }
  return run.merged;
}

function draftBump(run: Run, p: DepsPrRow, b: DepsBump): Draft {
  const subject = `${prSubject(p)} ${b.package}`;
  const imports = importsSection(run.readers, b, p.repo);
  const groups = run.readers.findingGroups();
  const fixes = fixesSection(groups, b, p.repo);
  const target = targetSection(groups, b);
  const history = historySection(run.readers, b, mergedOf(run), run.opts.readAtMs, run.incidents);
  run.gaps.push(...imports.gaps, ...findingGaps(subject, fixes, target), ...history.gaps);
  return {
    bump: b,
    jump: bumpJump(b.ecosystem, b.from, b.to),
    imports: imports.section,
    fixes,
    target,
    history: history.section,
    incidentsKnown: history.incidentsKnown,
  };
}

function draftPr(run: Run, p: DepsPrRow): PrDraft {
  const pkg = run.opts.pkg?.trim();
  const all = p.bumps ?? [];
  const wanted = pkg === undefined ? all : all.filter((b) => bumpMatchesPkg(b, pkg));
  const base = {
    itemId: p.itemId,
    repo: p.repo,
    number: p.number,
    title: p.title,
    url: p.url,
    bot: p.bot,
    kind: p.kind === "maintenance" ? ("maintenance" as const) : ("bumps" as const),
    bumpsTotal: all.length,
    bumpsFilteredOut: all.length - wanted.length,
  };
  if (expired(run.opts)) {
    // Every PR not reached is a gap, a maintenance PR (no bumps, so no count) included: its CI was not read either.
    run.gaps.push(depsGap("budget", prSubject(p), wanted.length > 0 ? wanted.length : null));
    return { ...base, reached: false, ci: null, drafts: [], bumpsNotAssessed: wanted.length };
  }
  if (p.unreadableBumps > 0) {
    run.gaps.push(depsGap("bumps_unreadable", prSubject(p), p.unreadableBumps));
  }
  if (p.headSha === null) run.gaps.push(depsGap("ci_no_head_sha", prSubject(p)));
  const ci = prCiSection(run.readers, p);
  if (wanted.length > DEPS_BUMP_CAP) {
    run.gaps.push(depsGap("bump_cap", prSubject(p), wanted.length - DEPS_BUMP_CAP));
  }
  const drafts: Draft[] = [];
  let late = 0;
  for (const b of wanted.slice(0, DEPS_BUMP_CAP)) {
    if (late > 0 || expired(run.opts)) late += 1;
    else drafts.push(draftBump(run, p, b));
  }
  if (late > 0) run.gaps.push(depsGap("budget", prSubject(p), late));
  return { ...base, reached: true, ci, drafts, bumpsNotAssessed: wanted.length - drafts.length };
}

const unavailable: DepsUpstreamOutcome = {
  kind: "gap",
  code: "unavailable",
  reason: DEPS_UPSTREAM_GAPS.unavailable,
};

async function upstreamFor(
  opts: DepsAssembleOptions,
  drafts: readonly Draft[],
): Promise<readonly DepsUpstreamOutcome[]> {
  if (drafts.length === 0) return [];
  if (opts.upstream === undefined) return drafts.map(() => unavailable);
  const requests = drafts.map((d) => ({ sourceRepoUrl: d.bump.sourceRepoUrl, to: d.bump.to }));
  const out = await opts.upstream(requests);
  // A reader that answered for fewer requests than asked leaves the rest unread, never misattributed.
  return drafts.map((_, i) => out[i] ?? unavailable);
}

/** One gap per upstream reason, counted (each bump's own outcome is in its section 6). */
function upstreamGaps(outcomes: readonly DepsUpstreamOutcome[]): DepsGap[] {
  const counts = new Map<string, number>();
  for (const o of outcomes) {
    if (o.kind === "gap") counts.set(o.reason, (counts.get(o.reason) ?? 0) + 1);
  }
  return [...counts].map(([reason, count]) => ({
    code: "upstream",
    reason: `${DEPS_GAP_REASONS.upstream}: ${reason}`,
    subject: null,
    count,
  }));
}

function dedupe(gaps: readonly DepsGap[]): DepsGap[] {
  const seen = new Set<string>();
  return gaps.filter((g) => {
    const k = `${g.code}\u0000${g.reason}\u0000${g.subject ?? ""}\u0000${g.count ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Assemble over injected readers (tests fake them; {@link assembleDepsUpdate} uses the SQL ones). */
export async function assembleDepsUpdateWith(
  readers: DepsReaders,
  opts: DepsAssembleOptions,
): Promise<DepsUpdateResult> {
  const sel = selectDepsScope(readers, {
    ...(opts.pkg === undefined ? {} : { pkg: opts.pkg }),
    ...(opts.service === undefined ? {} : { service: opts.service }),
  });
  if (!sel.ok) return sel;
  const run: Run = { readers, opts, gaps: [...sel.gaps], incidents: new Map() };
  const prDrafts = sel.prs.map((p) => draftPr(run, p));
  const flat = prDrafts.flatMap((p) => p.drafts);
  // The last index read, before the upstream step (U12: index reads first).
  const anyIncident = flat.length === 0 ? false : readers.hasAnyIncidentRecord();
  const outcomes = await upstreamFor(opts, flat);
  let i = 0;
  const prs: DepsPrAssessment[] = prDrafts.map(({ drafts, ...p }) => {
    const bumps = drafts.map(({ incidentsKnown, ...d }) => {
      const upstream = outcomes[i++] ?? unavailable;
      const risk = scoreBump({
        ...d,
        incidentsKnown,
        anyIncidentRecord: anyIncident,
        ci: p.ci,
        upstream,
      });
      return { ...d, upstream, risk };
    });
    return { ...p, bumps, score: prScore(bumps.map((b) => b.risk.score)) };
  });
  return {
    ok: true,
    scope: {
      pkg: opts.pkg?.trim() ?? null,
      service: sel.service,
      matched: sel.matched,
      assessed: prs.length,
      repos: [...new Set(prs.map((p) => p.repo))].sort(codeUnitCompare),
    },
    prs,
    gaps: dedupe([...run.gaps, ...upstreamGaps(outcomes)]),
  };
}

/** The entry point: the SQL readers over `db` (memoised per brief), then {@link assembleDepsUpdateWith}. */
export function assembleDepsUpdate(
  db: Database,
  opts: DepsAssembleOptions,
): Promise<DepsUpdateResult> {
  const readers = memoDepsReaders(sqlDepsReaders(db, { projectRepos: opts.projectRepos }));
  return assembleDepsUpdateWith(readers, opts);
}
