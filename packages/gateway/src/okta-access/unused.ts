/** Which Okta application assignments nobody uses (I74 (b)). Pure: rows in, verdicts out. */
import {
  DAY_MS,
  type OktaAccessRun,
  type OktaAccessState,
  type StoredAssignment,
  type StoredOktaApp,
} from "./types.ts";

export const FRESH_MS = 48 * 3_600_000;
/** An assignment in any other state may be one the person could not use. */
const USABLE: ReadonlySet<string> = new Set(["ACTIVE", "PROVISIONED"]);

export interface OktaAccessRules {
  readonly unusedDays: number;
  readonly oktaIgnore: readonly string[];
}

export type AssignmentVerdict =
  | { readonly state: "ignored" | "status" | "used" | "unused" }
  /** Unused so far; it counts from `dueAt` on. */
  | { readonly state: "early"; readonly dueAt: number };

export interface JudgedAssignment {
  readonly assignment: StoredAssignment;
  readonly verdict: AssignmentVerdict;
}

export interface OktaAppReview {
  readonly app: StoredOktaApp;
  /** `waiting`: its assignments were not read in the last two days, or the last read failed. */
  readonly state: "held_back" | "ignored" | "waiting" | "judged";
  readonly assignments: readonly JudgedAssignment[];
}

export interface OktaAccessReview {
  /**
   * `silent`: the log was read for long enough and shows no sign-in to any application, which
   * says more about the log than about the people.
   */
  readonly data: "none" | "stale" | "silent" | "fresh";
  readonly apps: readonly OktaAppReview[];
  /** Entries of `okta_ignore` that are the name or id of nothing here. */
  readonly ignoredNothing: readonly string[];
}

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const isNamed = (names: readonly (string | null)[], entry: string): boolean =>
  names.some((n) => n !== null && sameText(n, entry));

export const namesOfApp = (app: StoredOktaApp): readonly string[] => [app.appId, app.label];
export const namesOfPerson = (a: StoredAssignment): readonly (string | null)[] => [
  a.userId,
  a.userName,
];

function dataOf(run: OktaAccessRun, span: number, now: number): OktaAccessReview["data"] {
  const { appsAt, logReadTo, coveredFrom, ssoSeenOn } = run;
  if (appsAt === null || logReadTo === null || coveredFrom === null) return "none";
  if (now - appsAt >= FRESH_MS || now - logReadTo >= FRESH_MS) return "stale";
  const from = logReadTo - span;
  const seen = ssoSeenOn !== null && ssoSeenOn * DAY_MS >= from;
  return coveredFrom <= from && !seen ? "silent" : "fresh";
}

export function reviewOktaAccess(
  { run, apps }: OktaAccessState,
  { unusedDays, oktaIgnore }: OktaAccessRules,
  now: number,
): OktaAccessReview {
  const span = unusedDays * DAY_MS;
  const data = dataOf(run, span, now);
  const ignored = (names: readonly (string | null)[]) => oktaIgnore.some((e) => isNamed(names, e));
  const everyone = apps.flatMap((a) => [...namesOfApp(a), ...a.assignments.flatMap(namesOfPerson)]);
  const known = new Set(everyone.flatMap((n) => (n === null ? [] : [n.toLowerCase()])));
  const ignoredNothing =
    data === "none" ? [] : oktaIgnore.filter((e) => !known.has(e.toLowerCase()));
  if (data === "none" || data === "stale" || data === "silent") {
    return { data, apps: [], ignoredNothing };
  }

  const at = run.logReadTo ?? 0;
  const from = at - span;
  const judge = (a: StoredAssignment): AssignmentVerdict => {
    if (ignored(namesOfPerson(a))) return { state: "ignored" };
    if (a.status === null || !USABLE.has(a.status)) return { state: "status" };
    // Only the day is known, so the sign-in may have been at its very end.
    if (a.lastUsedOn !== null && (a.lastUsedOn + 1) * DAY_MS > from) return { state: "used" };
    const since = Math.max(run.coveredFrom ?? at, a.firstSeenAt, a.createdAt ?? 0);
    return since <= from ? { state: "unused" } : { state: "early", dueAt: since + span };
  };
  const review = (app: StoredOktaApp): OktaAppReview => {
    const none = { app, assignments: [] };
    if (app.heldBack) return { ...none, state: "held_back" };
    if (ignored(namesOfApp(app))) return { ...none, state: "ignored" };
    if (app.assignedAt === null || app.gap !== null || now - app.assignedAt >= FRESH_MS) {
      return { ...none, state: "waiting" };
    }
    const assignments = app.assignments.map((assignment) => ({
      assignment,
      verdict: judge(assignment),
    }));
    return { app, state: "judged", assignments };
  };
  return { data, apps: apps.map(review), ignoredNothing };
}

export const unusedOf = (review: OktaAppReview): readonly JudgedAssignment[] =>
  review.assignments.filter((a) => a.verdict.state === "unused");
