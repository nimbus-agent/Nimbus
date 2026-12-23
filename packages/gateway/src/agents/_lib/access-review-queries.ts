// Builds the access-review brief from what `access/read.ts` read (I72): no request, no write, no model.
import type { GapNote } from "@nimbus-dev/sdk";

import type { AccessState, Policy, Principal } from "../../access/types.ts";
import {
  entryParts,
  type PolicyReview,
  reviewAccess,
  type UnusedEntry,
} from "../../access/unused.ts";
import { buildOktaAccessPart } from "./access-review-okta.ts";
import type {
  AccessEntryRow,
  AccessPolicyRow,
  AccessReviewBrief,
  AccessReviewBuildContext,
  PolicyVerdict,
} from "./access-review-types.ts";
import { hardenedPlain } from "./render.ts";
import type { Cut } from "./supply-chain-types.ts";

const POLICIES_MAX = 40;
const ENTRIES_MAX = 40;
const HOLDERS_MAX = 10;
const NAME_MAX = 200;
const KEY_MAX = 800;

const plain = (text: string): string => hardenedPlain(text, NAME_MAX);

function cut<T, U>(all: readonly T[], max: number, show: (row: T) => U): Cut<U> {
  return { rows: all.slice(0, max).map(show), total: all.length };
}

/** Whether `target` (lower case) is this policy or one of its holders, by name or by ARN. */
function isNamed(policy: Policy, principals: ReadonlyMap<string, Principal>, target: string) {
  const names = [policy.key, policy.name].concat(
    policy.holders.flatMap((h) => [h, principals.get(h)?.name ?? h]),
  );
  return names.some((n) => n.toLowerCase() === target);
}

const byArn = (state: AccessState): ReadonlyMap<string, Principal> =>
  new Map(state.principals.map((p) => [p.arn, p]));

/** Whether the stored inventory has a policy, user, role or group of this name or ARN. */
export function knowsTarget(state: AccessState, target: string): boolean {
  const wanted = target.toLowerCase();
  const principals = byArn(state);
  return (
    state.principals.some((p) => [p.arn, p.name].some((n) => n.toLowerCase() === wanted)) ||
    state.policies.some((p) => isNamed(p, principals, wanted))
  );
}

/** Services whose use gives, or hands out, more access. */
const GIVES_ACCESS = /^(?:iam|identitystore|kms|organizations|ram|secretsmanager|sso|sts)$/;
const READS =
  /^(?:batchget|check|describe|download|get|head|list|lookup|query|scan|search|select|view)/;

/** 0 for access itself, 1 for anything that can write, 2 for reading. */
function riskOf(entry: string): number {
  const parts = entryParts(entry);
  if (parts === undefined || GIVES_ACCESS.test(parts.service)) return 0;
  return READS.test(parts.action) ? 2 : 1;
}

const riskOfPolicy = (review: PolicyReview): number =>
  review.findings.reduce((least, f) => Math.min(least, riskOf(f.entry)), 3);

function riskiestFirst(a: PolicyReview, b: PolicyReview): number {
  return (
    riskOfPolicy(a) - riskOfPolicy(b) ||
    b.policy.holders.length - a.policy.holders.length ||
    a.policy.key.localeCompare(b.policy.key)
  );
}

function entryRow(e: UnusedEntry): AccessEntryRow {
  const { rule, lastUsedAt, hasCondition } = e;
  return { entry: plain(e.entry), statement: e.statement + 1, rule, lastUsedAt, hasCondition };
}

function entriesOf(list: readonly UnusedEntry[]): Cut<AccessEntryRow> {
  const sorted = list.toSorted(
    (a, b) => riskOf(a.entry) - riskOf(b.entry) || a.entry.localeCompare(b.entry),
  );
  return cut(sorted, ENTRIES_MAX, entryRow);
}

function policyRow(
  review: PolicyReview,
  principals: ReadonlyMap<string, Principal>,
): AccessPolicyRow {
  const { policy, state, findings, early, dueAt, unknown } = review;
  return {
    name: plain(policy.name),
    key: hardenedPlain(policy.key, KEY_MAX),
    kind: policy.kind,
    state,
    holders: cut(policy.holders, HOLDERS_MAX, (arn) => {
      const p = principals.get(arn);
      return p === undefined ? "one that could not be read" : `${p.kind} ${plain(p.name)}`;
    }),
    findings: entriesOf(findings),
    early: entriesOf(early),
    dueAt,
    unknown,
  };
}

const total = (list: readonly PolicyReview[], of: (r: PolicyReview) => number): number =>
  list.reduce((n, r) => n + of(r), 0);

function totalsOf(reviews: readonly PolicyReview[]): AccessReviewBrief["totals"] {
  const states: Partial<Record<PolicyVerdict, number>> = {};
  for (const { state } of reviews) states[state] = (states[state] ?? 0) + 1;
  const due = reviews.flatMap((r) => (r.early.length > 0 && r.dueAt !== null ? [r.dueAt] : []));
  return {
    policies: reviews.length,
    withFindings: reviews.filter((r) => r.findings.length > 0).length,
    findings: total(reviews, (r) => r.findings.length),
    early: total(reviews, (r) => r.early.length),
    firstDueAt: due.length === 0 ? null : Math.min(...due),
    unknown: total(reviews, (r) => r.unknown),
    states,
  };
}

const policies = (n: number): string => (n === 1 ? "1 policy" : `${String(n)} policies`);

function gapsOf(state: AccessState | undefined, reviews: readonly PolicyReview[]): GapNote[] {
  if (state === undefined) return [];
  const { inventoryGap, reportsGap, heldBack } = state.run;
  const count = (verdict: PolicyVerdict) => reviews.filter((r) => r.state === verdict).length;
  const waiting = count("waiting");
  const failed = [...state.subjects.values()].filter((s) => s.gap !== null).length;
  const unclear = count("holders_unclear") + count("unreadable");
  const lines = [
    inventoryGap === null
      ? null
      : `The last read of what IAM grants failed: ${hardenedPlain(inventoryGap, 400)}`,
    reportsGap === null
      ? null
      : `The last run stopped before every use report was read: ${hardenedPlain(reportsGap, 400)}`,
    waiting === 0
      ? null
      : `${policies(waiting)} without a use report of the last two days: nothing is known about them. A later run goes on from there.`,
    failed === 0 ? null : `${String(failed)} use reports could not be read at their last try.`,
    unclear === 0
      ? null
      : `${policies(unclear)} whose text or holders could not all be read: never judged.`,
    heldBack === 0
      ? null
      : `${String(heldBack)} users, roles, groups or policies hold a planted decoy and are left out (see \`nimbus honeytoken\`).`,
  ];
  return lines
    .filter((detail) => detail !== null)
    .map((detail) => ({ category: "missing_connector", detail }));
}

export function buildAccessReviewBrief(
  ctx: AccessReviewBuildContext,
): Omit<AccessReviewBrief, "latencyMs"> {
  const { state, rules, now } = ctx;
  const target = ctx.target?.toLowerCase();
  const principals = state === undefined ? new Map<string, Principal>() : byArn(state);
  const review =
    state === undefined
      ? { inventory: "none" as const, untrackedRegions: [], policies: [] }
      : reviewAccess(state, rules, now);
  const reviews = review.policies.filter(
    (r) => target === undefined || isNamed(r.policy, principals, target),
  );
  const shown = target === undefined ? reviews.filter((r) => r.findings.length > 0) : reviews;
  const account = state?.run.account ?? null;
  const okta = ctx.okta === null ? null : buildOktaAccessPart(ctx.okta, rules, ctx.target, now);
  return {
    kind: "access_review",
    agentVersion: 1,
    generatedAt: now,
    gaps: [...gapsOf(state, reviews), ...(okta?.gaps ?? [])],
    query: { target: ctx.target === undefined ? null : hardenedPlain(ctx.target, KEY_MAX) },
    aws: ctx.aws,
    okta: okta?.part ?? null,
    syncProblem: ctx.syncProblem,
    account,
    unusedDays: rules.unusedDays,
    inventory: review.inventory,
    inventoryAt: state?.run.inventoryAt ?? null,
    untrackedRegions: review.untrackedRegions,
    terraformRepo: account === null ? null : ctx.terraformRepoOf(account),
    policies: cut(shown.toSorted(riskiestFirst), POLICIES_MAX, (r) => policyRow(r, principals)),
    unattached: cut(
      reviews.filter((r) => r.state === "unattached"),
      POLICIES_MAX,
      (r) => plain(r.policy.name),
    ),
    totals: totalsOf(reviews),
  };
}
