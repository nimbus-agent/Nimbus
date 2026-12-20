// The morning briefing's `deps` section (Phase 12 slice 8, rulings W6 and W7): the dependency-bot PRs the deps-watch
// pass alerted on since the last good briefing, each labelled with the team that owns its repository. Built in, over
// the stored markers: nothing is scored, fetched or sent at delivery (D45), so "routed to the team" means labelled and
// grouped by it, never delivered to it.
//
// Stated bound: the cutoff is the newest ok `briefing_run`; after a gap longer than briefing run retention
// (`pruneRuns`) no such row remains, the cutoff is null, and every still-open alerted PR is shown again. The cutoff is
// inclusive (`listAlertedOpenDepsPrs`): a marker stamped in the same millisecond as that run's `fired_at` is listed in
// the next briefing even if that run already showed it - shown twice rather than never.

import type { Database } from "bun:sqlite";
import { canonicalOwner } from "../../servicecatalog/owner-ref.ts";
import { buildServiceViews, type ServiceView } from "../../servicecatalog/service-view.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  type Ctx,
  link,
  notConnected,
  plain,
  type SectionOut,
  sourceCheck,
  txt,
} from "./briefing-section-kit.ts";
import { SECTION_SERVICES } from "./briefing-sources.ts";
import type { BriefingRow, RowPart } from "./briefing-types.ts";
import { type DepsWatchAlertedPr, listAlertedOpenDepsPrs } from "./deps-watch-store.ts";

/** The most PRs listed (W6): the top of the score order, chosen before the display order is applied. */
export const DEPS_SECTION_CAP = 10;

export const NO_OWNING_TEAM = "no owning team";

/** `fired_at` of the newest `ok` briefing run before `nowMs` (a manual run counts), or null when there is none. */
export function lastOkBriefingFiredAt(db: Database, nowMs: number): number | null {
  const r = db
    .query("SELECT MAX(fired_at) AS m FROM briefing_run WHERE status = 'ok' AND fired_at < ?")
    .get(nowMs) as { m: number | null } | null;
  return r?.m ?? null;
}

/** The canonical owners of every service that binds `repo` (`owner/name`), sorted and distinct. */
export function owningTeams(views: readonly ServiceView[], repo: string): string[] {
  if (repo === "") return [];
  const urn = `github:${repo}`.toLowerCase();
  const teams = new Set<string>();
  for (const v of views) {
    if (!v.repos.some((r) => r.toLowerCase() === urn)) continue;
    for (const o of v.owners) teams.add(canonicalOwner(o.value));
  }
  return [...teams].sort(codeUnitCompare);
}

type Listed = { readonly pr: DepsWatchAlertedPr; readonly teams: readonly string[] };

/** By first owning team (teamless last), then the W6 order the list already has (a stable sort). */
function byTeam(a: Listed, b: Listed): number {
  const ta = a.teams[0];
  const tb = b.teams[0];
  if (ta === undefined || tb === undefined) {
    if (ta === tb) return 0;
    return ta === undefined ? 1 : -1;
  }
  return codeUnitCompare(ta, tb);
}

function teamParts(teams: readonly string[]): RowPart[] {
  if (teams.length === 0) return [txt(NO_OWNING_TEAM)];
  const out: RowPart[] = [];
  teams.forEach((t, i) => {
    if (i > 0) out.push(txt(", "));
    out.push(plain(t));
  });
  return out;
}

function factorText(pr: DepsWatchAlertedPr): string {
  const known = pr.summary?.factors ?? [];
  return known.map((f) => f.evidence).join("; ");
}

function depsRow({ pr, teams }: Listed): BriefingRow {
  const row: RowPart[] = [
    link(pr.title, pr.url),
    txt(` - score ${pr.score.toFixed(2)} - `),
    ...teamParts(teams),
  ];
  const packages = pr.summary?.packages ?? [];
  if (packages.length > 0) {
    row.push(txt(" - "));
    packages.forEach((p, i) => {
      if (i > 0) row.push(txt(", "));
      row.push(plain(p));
    });
  }
  const why = factorText(pr);
  if (why !== "") row.push(txt(` - ${why}`));
  const first = packages[0];
  if (first !== undefined) {
    row.push(txt(" - run `nimbus deps update "), plain(first), txt("`"));
  }
  return row;
}

export function depsSection(ctx: Ctx): SectionOut {
  if (!sourceCheck(ctx, "Dependencies", SECTION_SERVICES.deps))
    return notConnected("deps", "Risky dependency PRs");
  const { db, nowMs } = ctx.input;
  const alerted = listAlertedOpenDepsPrs(db, lastOkBriefingFiredAt(db, nowMs));
  const views = alerted.length === 0 ? [] : buildServiceViews(db);
  const shown: Listed[] = alerted
    .slice(0, DEPS_SECTION_CAP)
    .map((pr) => ({ pr, teams: owningTeams(views, pr.repo) }))
    .sort(byTeam);
  const more = alerted.length - shown.length;
  return {
    block: {
      section: "deps",
      title: "Risky dependency PRs",
      rows: shown.map(depsRow),
      notes: more > 0 ? [`${String(more)} more open bump PRs scored above the threshold`] : [],
      emptyText: alerted.length === 0 ? "No new risky dependency PRs." : null,
    },
    counts: { riskyDepPrs: alerted.length },
  };
}
