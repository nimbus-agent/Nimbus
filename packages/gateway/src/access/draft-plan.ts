/**
 * What `nimbus access draft` would change, and the words it says it in: which entries of which policy, the
 * branch, the commit and the pull request. The repository may be public, so no account id, ARN, user or
 * role name is added to any of them. The policy's own name, already written out in that repository, is in
 * them without the account id.
 */
import type { AccessReviewConfig, TerraformMapping } from "../config/access-review-toml.ts";
import type { WantedPolicy } from "./terraform/find.ts";
import { DraftRefusal } from "./terraform/refusal.ts";
import { type AccessState, reportSubjectOf } from "./types.ts";
import { DAY_MS, type PolicyReview, reviewAccess, type UnusedEntry } from "./unused.ts";

export interface DraftRequest {
  /** The name of a policy, or its ARN; for an inline policy `<ARN of its holder>#<name>`. */
  readonly policy: string;
  /** The entries to take out; empty for all of its findings. */
  readonly only: readonly string[];
}

export interface DraftPlan {
  readonly name: string;
  /** The name as GitHub sees it: without the account id, should it have one in it. */
  readonly publicName: string;
  readonly documentHash: string;
  readonly wanted: WantedPolicy;
  readonly entries: readonly UnusedEntry[];
  readonly mapping: TerraformMapping;
  readonly unusedDays: number;
  /** No use is recorded from here on. */
  readonly unusedSince: number;
}

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

function onePolicy(policies: readonly PolicyReview[], wanted: string): PolicyReview {
  const same = (text: string): boolean => text.toLowerCase() === wanted.toLowerCase();
  const found = policies.filter(({ policy }) => same(policy.key) || same(policy.name));
  const [only, second] = found;
  if (only === undefined) throw new DraftRefusal("no policy of this name is known in the account");
  if (second === undefined) return only;
  const keys = found.slice(0, 10).map((p) => p.policy.key);
  throw new DraftRefusal(`several policies have this name; say which: ${keys.join(", ")}`);
}

function wantedEntries(
  { findings, early, dueAt, state }: PolicyReview,
  only: readonly string[],
): readonly UnusedEntry[] {
  if (state !== "judged") {
    throw new DraftRefusal("this policy is not judged; nimbus access unused says why");
  }
  if (findings.length === 0) {
    throw new DraftRefusal(
      early.length > 0 && dueAt !== null
        ? `nothing counts as unused before ${day(dueAt)}`
        : "no permission of this policy is known to be unused",
    );
  }
  const asked = only.map((e) => e.toLowerCase());
  const other = asked.find((e) => !findings.some((f) => f.entry.toLowerCase() === e));
  if (other !== undefined) {
    throw new DraftRefusal(`${other} is not an unused permission of this policy`);
  }
  return asked.length === 0
    ? findings
    : findings.filter((f) => asked.includes(f.entry.toLowerCase()));
}

function holderOf(state: AccessState, { policy }: PolicyReview): WantedPolicy["holder"] {
  if (policy.kind === "managed") return undefined;
  const holder = state.principals.find((p) => p.arn === reportSubjectOf(policy));
  if (holder === undefined || holder.kind === "group") {
    throw new DraftRefusal("only the inline policy of a user or a role can be drafted");
  }
  return { kind: holder.kind, name: holder.name };
}

export function planDraft(
  state: AccessState | undefined,
  config: AccessReviewConfig,
  request: DraftRequest,
  now: number,
): DraftPlan {
  if (state === undefined) throw new DraftRefusal("AWS has not been read yet");
  const review = reviewAccess(state, config, now);
  if (review.inventory !== "fresh") {
    throw new DraftRefusal("what IAM grants was not read whole in the last two days");
  }
  const chosen = onePolicy(review.policies, request.policy);
  const { policy } = chosen;
  const entries = wantedEntries(chosen, request.only);
  const mapping = config.terraform.find((t) => t.account === state.run.account);
  if (mapping === undefined) {
    throw new DraftRefusal("no [[access_review.terraform]] names the files of this AWS account");
  }
  const reportAt = state.subjects.get(reportSubjectOf(policy))?.reportAt ?? null;
  if (reportAt === null || policy.documentHash === null) {
    throw new DraftRefusal("this policy is not judged; nimbus access unused says why");
  }
  return {
    name: policy.name,
    publicName: policy.name.replaceAll(state.run.account, "<account>"),
    documentHash: policy.documentHash,
    wanted: { name: policy.name, holder: holderOf(state, chosen) },
    entries,
    mapping,
    unusedDays: config.unusedDays,
    unusedSince: reportAt - config.unusedDays * DAY_MS,
  };
}

/** One line of plain text in backticks, so no name from AWS is markup or a mention. */
const code = (text: string): string => `\`${text.replaceAll(/[^\x20-\x7e]|`/g, "?")}\``;

export function draftBranch(name: string, hex: string): string {
  const slug = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "")
    .join("-")
    .slice(0, 40);
  return `nimbus/least-privilege-${slug === "" ? "policy" : slug.replace(/-$/, "")}-${hex}`;
}

const count = (n: number): string =>
  n === 1 ? "1 unused permission" : `${String(n)} unused permissions`;

export const draftTitle = ({ publicName, entries }: DraftPlan): string =>
  `Remove ${count(entries.length)} from the IAM policy ${code(publicName)}`.slice(0, 250);

function entryLine({ entry, statement, rule, lastUsedAt }: UnusedEntry, since: number): string {
  const what = rule === "service" ? `anything of ${code(entry.split(":")[0] ?? "")}` : "it";
  const used =
    lastUsedAt === null
      ? `no use of ${what} recorded since ${day(since)}`
      : `last use of ${what} on ${day(lastUsedAt)}`;
  return `- ${code(entry)} (statement ${String(statement + 1)}): ${used}`;
}

export function draftBody(plan: DraftPlan): string {
  return [
    `IAM's reports of last use show that nobody used these permissions of ${code(plan.publicName)} for ${String(plan.unusedDays)} days or more:`,
    "",
    ...plan.entries.map((e) => entryLine(e, plan.unusedSince)),
    "",
    "Before you merge:",
    "",
    `- A job that runs once a quarter or once a year looks unused after ${String(plan.unusedDays)} days.`,
    "- What IAM records can be four hours behind, and it goes back less far in a new Region.",
    "- `terraform plan` should show a change to this policy alone.",
    "",
    "Drafted by Nimbus from the text in this repository, which was the same as the policy in AWS.",
  ].join("\n");
}
