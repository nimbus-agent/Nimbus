/**
 * How often the order of the listed deployments was right, from what is known of closed incidents: a pure count.
 * It changes nothing about the order, and it holds counts only, no percentage.
 */

import type { Undone } from "./candidate-undone.ts";
import type { CandidateReason, ChangeCandidate } from "./incident-record-types.ts";
import type { RecordCandidates } from "./record-candidates.ts";

/** Where the answer comes from. The kinds are counted apart: each is mistaken in its own way. */
export const TRUTH_KINDS = ["marked", "undone_by_people", "undone_by_nimbus"] as const;
export type TruthKind = (typeof TRUTH_KINDS)[number];

/** The deployments that count as the cause, or that none of the listed ones was it. */
export type Truth = {
  readonly deploymentIds: readonly string[];
  readonly none: boolean;
  /** "None" was said of an earlier version of the list. */
  readonly outdated?: true;
};

export type CauseCase = {
  readonly origin: RecordCandidates["status"];
  /** In list order: own ones newest first, then those of the services it depends on. */
  readonly candidates: readonly ChangeCandidate[];
  /** Null: nothing is known. */
  readonly truth: Readonly<Record<TruthKind, Truth | null>>;
};

/** Each picks one own deployment by a rule: the order in use, and two that pass over some. */
export type RuleId = "newest" | "skip_unsuccessful" | "skip_same_commit";

export type TruthCount = {
  readonly known: number;
  /** Marked, but no longer in the list. */
  readonly unlisted: number;
  /** "None of these" was said of an earlier version of the list. */
  readonly outdated: number;
  /** Several were undone, which does not say which one it was. */
  readonly severalUndone: number;
  /** One answer, and two or more deployments to choose from. `was` and `rules` count these. */
  readonly comparable: number;
  readonly was: {
    readonly last: number;
    readonly earlier: number;
    readonly dependency: number;
    readonly none: number;
  };
  /** Null below `ENOUGH` comparable incidents. */
  readonly rules: Readonly<Record<RuleId, number>> | null;
};

export const ENOUGH = 10;

const isNimbus = (u: Undone): boolean => u.by === "nimbus_rollback";

/** Nimbus's rollback deploys the earlier commit again, and a pipeline may report that as a deployment. */
const broughtBackByNimbus = (u: Undone, all: readonly Undone[]): boolean =>
  u.by === "redeployment" && all.some((r) => isNimbus(r) && r.atMs <= u.atMs);

/** Undone from the alert until the incident closed; without a closing time nothing is known of that. */
export function truthOf(
  { mark, openedAtMs, undone }: Pick<RecordCandidates, "mark" | "openedAtMs" | "undone">,
  closedAtMs: number | null,
): CauseCase["truth"] {
  const undoneBy = (counts: (u: Undone, all: readonly Undone[]) => boolean): Truth | null => {
    if (closedAtMs === null) return null;
    const deploymentIds = Object.entries(undone)
      .filter(([, all]) =>
        all.some((u) => u.atMs >= openedAtMs && u.atMs <= closedAtMs && counts(u, all)),
      )
      .map(([id]) => id);
    return deploymentIds.length === 0 ? null : { deploymentIds, none: false };
  };
  const marked = (): Truth | null => {
    if (mark === null) return null;
    return mark.verdict === "none"
      ? { deploymentIds: [], none: true, ...(mark.olderVersion ? { outdated: true } : {}) }
      : { deploymentIds: [mark.deploymentId], none: false };
  };
  return {
    marked: marked(),
    undone_by_people: undoneBy((u, all) => !isNimbus(u) && !broughtBackByNimbus(u, all)),
    undone_by_nimbus: undoneBy(isNimbus),
  };
}

type Answered = { readonly candidates: readonly ChangeCandidate[]; readonly truth: Truth };

const isListed = ({ candidates, truth }: Answered): boolean =>
  truth.none || truth.deploymentIds.some((id) => candidates.some((c) => c.deployment.id === id));

const own = (a: Answered): ChangeCandidate[] => a.candidates.filter((c) => c.group === "own");

function whichWas(a: Answered): keyof TruthCount["was"] {
  if (a.truth.none) return "none";
  const at = own(a).findIndex((c) => c.deployment.id === a.truth.deploymentIds[0]);
  if (at === -1) return "dependency";
  return at === 0 ? "last" : "earlier";
}

const without =
  (code: CandidateReason["code"]) =>
  (c: ChangeCandidate): boolean =>
    c.reasons.every((r) => r.code !== code);

const PICKS: Readonly<Record<RuleId, (c: ChangeCandidate) => boolean>> = {
  newest: () => true,
  skip_unsuccessful: without("marked_unsuccessful"),
  skip_same_commit: without("same_commit_as_before"),
};

function count(cases: readonly CauseCase[], kind: TruthKind): TruthCount {
  const answered = cases.flatMap(({ candidates, truth }): Answered[] => {
    const t = truth[kind];
    return t === null ? [] : [{ candidates, truth: t }];
  });
  const current = answered.filter((a) => a.truth.outdated !== true);
  const listed = current.filter(isListed);
  const single = listed.filter((a) => a.truth.deploymentIds.length <= 1);
  const comparable = single.filter((a) => a.candidates.length >= 2);
  const was = { last: 0, earlier: 0, dependency: 0, none: 0 };
  for (const a of comparable) was[whichWas(a)] += 1;
  const right = (rule: RuleId): number =>
    comparable.filter((a) => {
      const picked = own(a).find(PICKS[rule]);
      return picked !== undefined && a.truth.deploymentIds.includes(picked.deployment.id);
    }).length;
  return {
    known: answered.length,
    unlisted: current.length - listed.length,
    outdated: answered.length - current.length,
    severalUndone: listed.length - single.length,
    comparable: comparable.length,
    was,
    rules:
      comparable.length < ENOUGH
        ? null
        : {
            newest: right("newest"),
            skip_unsuccessful: right("skip_unsuccessful"),
            skip_same_commit: right("skip_same_commit"),
          },
  };
}

export function causeReport(cases: readonly CauseCase[]): Readonly<Record<TruthKind, TruthCount>> {
  return {
    marked: count(cases, "marked"),
    undone_by_people: count(cases, "undone_by_people"),
    undone_by_nimbus: count(cases, "undone_by_nimbus"),
  };
}
