// The Okta part of `nimbus access unused` (I74), from what `okta-access/read.ts` read: no request, no write, no model.
import type { GapNote } from "@nimbus-dev/sdk";

import type { OktaAccessState } from "../../okta-access/types.ts";
import {
  type JudgedAssignment,
  namesOfApp,
  namesOfPerson,
  type OktaAccessRules,
  type OktaAppReview,
  reviewOktaAccess,
} from "../../okta-access/unused.ts";
import type {
  OktaAccessBuildInput,
  OktaAccessPart,
  OktaAppRow,
  OktaPersonRow,
} from "./access-review-types.ts";
import { hardenedPlain } from "./render.ts";
import type { Cut } from "./supply-chain-types.ts";

const APPS_MAX = 40;
const PEOPLE_MAX = 40;
const IGNORED_MAX = 20;
const NAME_MAX = 200;

const THROUGH = { USER: "direct", GROUP: "group" } as const;

const plain = (text: string): string => hardenedPlain(text, NAME_MAX);
const has = (names: readonly (string | null)[], wanted: string): boolean =>
  names.some((n) => n?.toLowerCase() === wanted);

/** Whether a stored application or person has this name or id. */
export function oktaKnowsTarget({ apps }: OktaAccessState, target: string): boolean {
  const wanted = target.toLowerCase();
  return apps.some(
    (a) => has(namesOfApp(a), wanted) || a.assignments.some((p) => has(namesOfPerson(p), wanted)),
  );
}

/** The application whole when it is the one asked about, else the asked person's own assignments in it. */
function narrowed(review: OktaAppReview, target: string | undefined): OktaAppReview[] {
  if (target === undefined || has(namesOfApp(review.app), target)) return [review];
  const assignments = review.assignments.filter((a) => has(namesOfPerson(a.assignment), target));
  return assignments.length === 0 ? [] : [{ ...review, assignments }];
}

function personRow({ assignment, verdict }: JudgedAssignment): OktaPersonRow {
  const { userId, userName, scope, lastUsedOn } = assignment;
  return {
    name: plain(userName ?? userId),
    through: scope === null ? "unknown" : THROUGH[scope],
    lastUsedOn,
    dueAt: verdict.state === "early" ? verdict.dueAt : null,
  };
}

function peopleOf(
  { assignments }: OktaAppReview,
  state: JudgedAssignment["verdict"]["state"],
): Cut<OktaPersonRow> {
  const found = assignments.filter((a) => a.verdict.state === state).map(personRow);
  return {
    rows: found.toSorted((a, b) => a.name.localeCompare(b.name)).slice(0, PEOPLE_MAX),
    total: found.length,
  };
}

function appRow(review: OktaAppReview): OktaAppRow {
  const { app, state, assignments } = review;
  const early = peopleOf(review, "early");
  const due = assignments.flatMap(({ verdict: v }) => (v.state === "early" ? [v.dueAt] : []));
  return {
    label: plain(app.label === "" ? app.appId : app.label),
    state,
    assigned: assignments.length,
    unused: peopleOf(review, "unused"),
    early,
    firstDueAt: due.length === 0 ? null : Math.min(...due),
    used: assignments.filter((a) => a.verdict.state === "used").length,
    notJudged: assignments.filter((a) => ["ignored", "status"].includes(a.verdict.state)).length,
  };
}

function gapsOf(state: OktaAccessState | undefined, apps: readonly OktaAppReview[]): GapNote[] {
  if (state === undefined) return [];
  const { appsGap, logGap } = state.run;
  const waiting = apps.filter((a) => a.state === "waiting").length;
  const held = state.apps.filter((a) => a.heldBack).length;
  const lines = [
    appsGap === null ? null : `The last read of Okta's applications failed: ${plain(appsGap)}`,
    logGap === null ? null : `The last read of Okta's sign-ins failed: ${plain(logGap)}`,
    waiting === 0
      ? null
      : `${String(waiting)} Okta applications whose assignments were not read whole in the last two days: not judged.`,
    held === 0
      ? null
      : `${String(held)} Okta applications hold a planted decoy and are left out (see \`nimbus honeytoken\`).`,
  ];
  return lines
    .filter((detail) => detail !== null)
    .map((detail) => ({ category: "missing_connector", detail }));
}

const totalOf = (rows: readonly OktaAppRow[], of: (r: OktaAppRow) => number): number =>
  rows.reduce((n, r) => n + of(r), 0);

export function buildOktaAccessPart(
  { state, syncProblem }: OktaAccessBuildInput,
  rules: OktaAccessRules,
  target: string | undefined,
  now: number,
): { part: OktaAccessPart; gaps: GapNote[] } {
  const review =
    state === undefined
      ? { data: "none" as const, apps: [], ignoredNothing: [] }
      : reviewOktaAccess(state, rules, now);
  const wanted = target?.toLowerCase();
  const asked = review.apps.flatMap((a) => narrowed(a, wanted));
  const rows = asked.map(appRow);
  const shown = (wanted === undefined ? rows.filter((r) => r.unused.total > 0) : rows).toSorted(
    (a, b) => b.unused.total - a.unused.total || a.label.localeCompare(b.label),
  );
  const due = rows.flatMap((r) => (r.firstDueAt === null ? [] : [r.firstDueAt]));
  const part: OktaAccessPart = {
    syncProblem,
    data: review.data,
    coveredFrom: state?.run.coveredFrom ?? null,
    readTo: state?.run.logReadTo ?? null,
    apps: { rows: shown.slice(0, APPS_MAX), total: shown.length },
    otherApps: state?.run.otherApps ?? 0,
    ignoredNothing: {
      rows: review.ignoredNothing.slice(0, IGNORED_MAX).map(plain),
      total: review.ignoredNothing.length,
    },
    totals: {
      apps: rows.length,
      withUnused: rows.filter((r) => r.unused.total > 0).length,
      unused: totalOf(rows, (r) => r.unused.total),
      early: totalOf(rows, (r) => r.early.total),
      firstDueAt: due.length === 0 ? null : Math.min(...due),
      notJudged: totalOf(rows, (r) => r.notJudged),
    },
  };
  return { part, gaps: gapsOf(state, asked) };
}
