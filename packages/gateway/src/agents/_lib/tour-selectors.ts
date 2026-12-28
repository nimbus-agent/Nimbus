// packages/gateway/src/agents/_lib/tour-selectors.ts

/**
 * The six deterministic `nimbus wow` tour SELECTORS — one per {@link TourStepKind} — each asking
 * "is there something in this index worth showing, and with what arguments?".
 *
 * Every selector's predicate IS the agent's own read predicate, imported — never a re-written
 * `SELECT 1 FROM <table>`. Lives in `agents/_lib/` for the reason `tour-types.ts` states: static
 * rule D22(d) forbids importing an `agents/<name>.ts` emitter (or query module) from outside
 * `ipc/agents-rpc.ts`, and `agents/_lib/` is the precedent-established exception.
 */
import type { Database } from "bun:sqlite";
import { isAbsolute, join, relative } from "node:path";
import { listDecisions } from "../../decisions/decision-store.ts";
import { DECISIONS_DEFAULT_WINDOW_MS } from "../../decisions/decision-types.ts";
import { enumeratePaths } from "../../fleet/fleet-sweep-enumerators.ts";
import { listVisibleConsolidated } from "../../glossary/glossary-store.ts";
import { glossarySets } from "../../glossary/glossary-visibility.ts";
import type { SourceMapping } from "../../sources/source-mapping.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  selectActivePrs,
  selectIncidentsResponded,
  selectMergedPrs,
  selectMessages,
  selectReviews,
  selectTicketsOpened,
  type Window,
} from "../standup-queries.ts";
import { pickDemoSymbol } from "./demo-symbol.ts";
import { selectNewestIncident } from "./oncall-queries.ts";
import type { TourScope } from "./tour-scope.ts";
import type { TourStepKind } from "./tour-types.ts";

export interface TourCandidate {
  readonly title: string;
  readonly args: readonly string[];
  readonly reason: string;
}
export type TourSelectorResult = { readonly ok: TourCandidate } | { readonly skip: string };
export interface TourSelectorCtx {
  readonly db: Database;
  readonly nowMs: number;
  /** `[[filesystem.roots]]` paths, VERBATIM as configured (what `pickDemoSymbol` keys on). */
  readonly fsRoots: readonly string[];
  /** `ownershipRoots(configDir)` — the git-aware roots the ownership pass covers. */
  readonly ownershipRoots: readonly string[];
  /** `[decisions] min_confidence`, or 0 — the SAME default `handleDecisions` applies. */
  readonly decisionsMinConfidence: number;
  /** `sourceMappingFor(configDir)` — the SAME mapping `handleDecisions` reads under. */
  readonly mapping: SourceMapping;
  /** Resolves "me", or null. MUST NOT throw. */
  readonly resolveSelf: () => Promise<string | null>;
  /**
   * `tour.plan({ root })`: narrows `why` and `owners` to one folder. Absent = the whole index.
   * The other four steps are not about a folder (incidents, your activity, decisions, terms) and
   * ignore it.
   */
  readonly scope?: TourScope;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function selectWhy(ctx: TourSelectorCtx): TourSelectorResult {
  if (ctx.scope !== undefined) return selectWhyScoped(ctx, ctx.scope);
  for (const root of ctx.fsRoots) {
    const sym = pickDemoSymbol(ctx.db, root);
    if (sym !== null) {
      return {
        ok: {
          title: "Why this code exists",
          args: [join(root, sym.file), "--line", String(sym.line)],
          reason: `symbol \`${sym.name}\``,
        },
      };
    }
  }
  return { skip: "no indexed symbols in configured roots" };
}

function selectWhyScoped(ctx: TourSelectorCtx, scope: TourScope): TourSelectorResult {
  for (const { root, under } of scope.whyRoots) {
    const sym =
      under === undefined
        ? pickDemoSymbol(ctx.db, root)
        : pickDemoSymbol(ctx.db, root, { under, caseFold: scope.caseFold === true });
    if (sym !== null) {
      return {
        ok: {
          title: "Why this code exists",
          args: [join(root, sym.file), "--line", String(sym.line)],
          reason: `symbol \`${sym.name}\``,
        },
      };
    }
  }
  return { skip: "no indexed symbols under the requested folder" };
}

function selectOwners(ctx: TourSelectorCtx): TourSelectorResult {
  const scope = ctx.scope;
  // Scoped, `ownershipRoots` holds only the roots the folder touches; none means the folder is
  // outside every git-aware root — the enumerator's "none configured" would be false here.
  if (scope !== undefined && ctx.ownershipRoots.length === 0) {
    return { skip: "the requested folder is not under a git-aware root" };
  }
  const { subjects, emptyReason } = enumeratePaths(ctx.db, ctx.ownershipRoots, "path", null);
  // No subjects at all: `enumeratePaths` itself already knows WHY (no git-aware roots configured
  // vs. the ownership pass never having run vs. every node lying outside the configured roots) —
  // two opposite fixes collapsed into one generic message otherwise. `finish()` guarantees
  // `emptyReason` is non-null whenever `subjects` is empty; the `??` is a defensive fallback only.
  if (subjects.length === 0) return { skip: emptyReason ?? "no ownership pass data indexed" };
  const files: string[] = [];
  const dirs: string[] = [];
  for (const s of subjects) {
    const p = s.params["path"];
    if (p === undefined) continue;
    (s.key.startsWith("paths:file:") ? files : dirs).push(p);
  }
  // Subjects exist, but this selector needs BOTH a file and a directory to rank ownership —
  // `enumeratePaths` has nothing more specific to say here (its own `emptyReason` is null once
  // subjects is non-empty), so this stays the generic message.
  if (dirs.length === 0 || files.length === 0) return { skip: "no ownership pass data indexed" };
  if (scope !== undefined) return rankOwners(ctx, scope, files, dirs);
  return rankOwners(ctx, undefined, files, dirs);
}

function rankOwners(
  ctx: TourSelectorCtx,
  scope: TourScope | undefined,
  allFiles: readonly string[],
  allDirs: readonly string[],
): TourSelectorResult {
  const files = scope === undefined ? allFiles : allFiles.filter((f) => scope.within(f));
  const dirs = scope === undefined ? allDirs : allDirs.filter((d) => scope.within(d));
  if (scope !== undefined && (dirs.length === 0 || files.length === 0)) {
    return { skip: "no ownership data under the requested folder" };
  }
  // A configured root is never the answer when a narrower directory exists, and nor is the
  // requested folder itself: every file in scope lies under it, so it would always outrank the
  // busiest directory inside it.
  const roots = new Set(ctx.ownershipRoots);
  const nonRoot = dirs.filter(
    (d) => !roots.has(d) && (scope === undefined || relative(scope.root, d) !== ""),
  );
  const pool = nonRoot.length > 0 ? nonRoot : dirs;
  // The same containment fence `matchConfiguredRoot` uses — separator-safe on every OS, and
  // `/repo/src` never claims `/repo/src-old/x.ts` the way a `startsWith` would.
  const isUnder = (d: string, f: string): boolean => {
    const rel = relative(d, f);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  };
  const under = (d: string): number => files.filter((f) => isUnder(d, f)).length;
  const ranked = pool
    .map((d) => ({ d, n: under(d) }))
    .sort((a, b) => b.n - a.n || codeUnitCompare(a.d, b.d));
  const best = ranked[0];
  if (best === undefined || best.n === 0) return { skip: "no ownership pass data indexed" };
  return {
    ok: {
      title: "Who owns this code",
      args: [best.d],
      reason: `${String(best.n)} file${best.n === 1 ? "" : "s"} under ownership`,
    },
  };
}

function selectOncall(ctx: TourSelectorCtx): TourSelectorResult {
  const inc = selectNewestIncident(ctx.db);
  if (inc === null) return { skip: "no indexed incidents" };
  return {
    ok: { title: "On-call triage", args: ["--incident", inc.id], reason: `incident: ${inc.title}` },
  };
}

async function selectStandup(ctx: TourSelectorCtx): Promise<TourSelectorResult> {
  const skip: TourSelectorResult = { skip: "no recent activity attributable to you" };
  let me: string | null;
  try {
    me = await ctx.resolveSelf();
  } catch {
    return skip;
  }
  if (me === null) return skip;
  const w: Window = { fromMs: ctx.nowMs - DAY_MS, toMs: ctx.nowMs };
  const lanes = [
    selectActivePrs,
    selectMergedPrs,
    selectReviews,
    selectTicketsOpened,
    selectIncidentsResponded,
    selectMessages,
  ];
  const hasRecentActivity = lanes.some((lane) => lane(ctx.db, w, me).length > 0);
  return hasRecentActivity
    ? {
        ok: {
          title: "Your last 24 hours",
          args: [],
          reason: "activity attributed to you in the last 24h",
        },
      }
    : skip;
}

function selectDecisions(ctx: TourSelectorCtx): TourSelectorResult {
  const rows = listDecisions(ctx.db, {
    sinceMs: ctx.nowMs - DECISIONS_DEFAULT_WINDOW_MS,
    minConfidence: ctx.decisionsMinConfidence,
    limit: 1,
    mapping: ctx.mapping,
  });
  return rows.length > 0
    ? {
        ok: {
          title: "Decisions your team made",
          args: [],
          reason: "extracted decisions in the last 90 days",
        },
      }
    : { skip: "no extracted decisions in the last 90 days" };
}

function selectGlossary(ctx: TourSelectorCtx): TourSelectorResult {
  // The same visibility rule `nimbus glossary` applies: a step whose only terms are hidden by the
  // mapping would open on an empty glossary.
  const sets = glossarySets(ctx.db, ctx.mapping);
  return listVisibleConsolidated(ctx.db, 1, sets, { recomputeStats: false }).length > 0
    ? {
        ok: {
          title: "Your team's vocabulary",
          args: [],
          reason: "consolidated glossary terms are indexed",
        },
      }
    : { skip: "no consolidated glossary terms" };
}

export const TOUR_SELECTORS: Readonly<
  Record<TourStepKind, (ctx: TourSelectorCtx) => TourSelectorResult | Promise<TourSelectorResult>>
> = {
  why: selectWhy,
  owners: selectOwners,
  oncall: selectOncall,
  standup: selectStandup,
  decisions: selectDecisions,
  glossary: selectGlossary,
};
