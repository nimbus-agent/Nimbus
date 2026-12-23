/**
 * When a permission counts as unused (I72). A wrong answer breaks production, so everything that is
 * not known to be unused is unknown, and Nimbus must itself have watched the grant for the whole
 * time: AWS gives no date for an inline policy or for an attachment.
 */
import { globMatches } from "../finops/cost-rules.ts";
import {
  type AccessState,
  type Policy,
  type PolicyEntry,
  type Principal,
  reportSubjectOf,
  type StoredPolicy,
  type UseRow,
} from "./types.ts";

export const DAY_MS = 86_400_000;
/** An inventory or a report this old says nothing. */
export const FRESH_MS = 2 * DAY_MS;

export type Exclusion =
  | "ignored"
  | "service_role"
  | "group"
  | "boundary"
  | "holders_unclear"
  | "unreadable";

const SERVICE_ROLE = /:role\/(?:aws-service-role|aws-reserved)\//;

/** Why nothing in this policy may ever be called unused, or undefined. */
export function exclusionOf(
  policy: Policy,
  principals: ReadonlyMap<string, Principal>,
  ignore: readonly string[],
): Exclusion | undefined {
  if (policy.holdersUnclear || policy.holders.some((h) => !principals.has(h))) {
    return "holders_unclear";
  }
  if ([policy.key, ...policy.holders].some((arn) => ignore.some((g) => globMatches(g, arn)))) {
    return "ignored";
  }
  if (policy.holders.some((h) => SERVICE_ROLE.test(h))) return "service_role";
  if (policy.holders.some((h) => principals.get(h)?.kind === "group")) return "group";
  if (policy.boundaryUses > 0) return "boundary";
  return policy.documentHash === null ? "unreadable" : undefined;
}

export interface EntryParts {
  readonly service: string;
  readonly action: string;
}

const isPattern = (text: string): boolean => /[*?]/.test(text);

/** The two halves of an entry, lower case; undefined when its service is not one plain name. */
export function entryParts(entry: string): EntryParts | undefined {
  const at = entry.indexOf(":");
  const service = entry.slice(0, at).toLowerCase();
  return at < 1 || isPattern(service)
    ? undefined
    : { service, action: entry.slice(at + 1).toLowerCase() };
}

/** What a use report must say for one entry to be judged; undefined when no report can settle it. */
function askable({ entry, notResource }: PolicyEntry): EntryParts | undefined {
  const parts = entryParts(entry);
  if (parts === undefined || notResource) return undefined;
  // AWS does not track iam:PassRole, so an entry that covers it can be in use without a trace.
  return parts.service === "iam" && globMatches(parts.action, "passrole") ? undefined : parts;
}

/** The rows of a report that bear on `entries`. The rest is not stored. */
export function relevantUse(entries: readonly PolicyEntry[], rows: readonly UseRow[]): UseRow[] {
  const wanted = new Set<string>();
  for (const e of entries) {
    const parts = askable(e);
    if (parts === undefined) continue;
    wanted.add(`${parts.service}:`);
    if (!isPattern(parts.action)) wanted.add(`${parts.service}:${parts.action}`);
  }
  return rows.filter((r) => wanted.has(`${r.service}:${r.action}`));
}

export interface UnusedEntry extends PolicyEntry {
  /** `service`: nothing of the service was used. `action`: the service was, this action was not. */
  readonly rule: "service" | "action";
  readonly lastUsedAt: number | null;
}

type Verdict = UnusedEntry | "in_use" | "unknown";

function judge(
  entry: PolicyEntry,
  use: readonly UseRow[],
  usedSince: number,
  everyRegionTracked: boolean,
): Verdict {
  const parts = askable(entry);
  if (parts === undefined) return "unknown";
  const rowOf = (action: string): UseRow | undefined =>
    use.find((r) => r.service === parts.service && r.action === action);
  const recent = (row: UseRow): boolean => row.lastUsedAt !== null && row.lastUsedAt >= usedSince;
  const unused = (rule: UnusedEntry["rule"], { lastUsedAt }: UseRow): Verdict =>
    everyRegionTracked ? { ...entry, rule, lastUsedAt } : "unknown";
  const service = rowOf("");
  if (service === undefined) return "unknown";
  if (!recent(service)) return unused("service", service);
  if (isPattern(parts.action)) return "unknown";
  const action = rowOf(parts.action);
  if (action === undefined) return "unknown";
  return recent(action) ? "in_use" : unused("action", action);
}

export interface PolicyReview {
  readonly policy: StoredPolicy;
  /** Excluded and unattached policies are listed, never judged; `waiting` has no fresh report. */
  readonly state: Exclusion | "unattached" | "waiting" | "judged";
  /** Unused, and watched for long enough. */
  readonly findings: readonly UnusedEntry[];
  /** Look unused so far; they count from `dueAt` on. */
  readonly early: readonly UnusedEntry[];
  readonly dueAt: number | null;
  readonly unknown: number;
}

export interface AccessReview {
  readonly inventory: "none" | "stale" | "fresh";
  /** While one of these Regions is on, nothing is called unused: a use there leaves no trace. */
  readonly untrackedRegions: readonly string[];
  readonly policies: readonly PolicyReview[];
}

export interface AccessRules {
  readonly unusedDays: number;
  readonly ignore: readonly string[];
}

export function reviewAccess(
  state: AccessState,
  { unusedDays, ignore }: AccessRules,
  now: number,
): AccessReview {
  const { inventoryAt, untrackedRegions } = state.run;
  if (inventoryAt === null) return { inventory: "none", untrackedRegions, policies: [] };
  if (now - inventoryAt >= FRESH_MS) return { inventory: "stale", untrackedRegions, policies: [] };
  const principals = new Map(state.principals.map((p) => [p.arn, p]));
  const span = unusedDays * DAY_MS;

  const review = (policy: StoredPolicy): PolicyReview => {
    const none = { policy, findings: [], early: [], dueAt: null, unknown: 0 };
    const exclusion = exclusionOf(policy, principals, ignore);
    if (exclusion !== undefined) return { ...none, state: exclusion };
    if (policy.newestHolderSince === null) return { ...none, state: "unattached" };
    const subject = reportSubjectOf(policy);
    const reportAt = state.subjects.get(subject)?.reportAt ?? null;
    if (reportAt === null || now - reportAt >= FRESH_MS) return { ...none, state: "waiting" };
    const use = state.uses.get(subject) ?? [];
    const verdicts = policy.entries.map((e) =>
      judge(e, use, reportAt - span, untrackedRegions.length === 0),
    );
    const unused = verdicts.filter((v): v is UnusedEntry => typeof v !== "string");
    const dueAt = Math.max(policy.hashSince, policy.newestHolderSince) + span;
    // A report from before the days were over cannot tell of the last of them.
    const due = dueAt <= reportAt;
    return {
      policy,
      state: "judged",
      findings: due ? unused : [],
      early: due ? [] : unused,
      dueAt: due ? null : dueAt,
      unknown: verdicts.filter((v) => v === "unknown").length,
    };
  };
  return { inventory: "fresh", untrackedRegions, policies: state.policies.map(review) };
}
