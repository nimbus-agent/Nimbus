// The posture brief's interleaved disclosures (I31): everything that kept a finding from being read stands above
// `## Summary`, where a rewrite cannot reach it. The renderer and `brief-contract.ts` both call `postureDisclosures`.

import { awsRegionsLine } from "./aws-security-coverage.ts";
import type { Disclosure } from "./brief-disclosures.ts";
import { GUARDDUTY } from "./guardduty-coverage.ts";
import type { PostureBrief, PostureSource, PostureSourceState } from "./posture-types.ts";
import { SECURITY_HUB } from "./securityhub-coverage.ts";

export const POSTURE_SOURCE_LABELS: Readonly<Record<PostureSource, string>> = {
  wiz: "Wiz",
  guardduty: "GuardDuty",
  securityhub: "Security Hub",
  kubernetes: "Kubernetes",
  trivy: "Trivy",
};

/** Why a source could not be read, after its name. `partly_read` has a line of its own, which names the Regions. */
export const SOURCE_STATE_TEXT: Readonly<
  Record<Exclude<PostureSourceState, "ok" | "partly_read">, string>
> = {
  off: "is switched off",
  misconfigured: "is not read, because its settings hold a mistake",
  not_connected: "is not connected",
  paused: "is paused",
  unauthenticated: "was refused at its last sync (sign in again)",
  never_synced: "has not finished a sync yet",
  failing: "failed at its last sync",
};

/** What is wrong with a source, in one sentence, or null. */
export function sourceStateLine(
  label: string,
  s: { readonly state: PostureSourceState; readonly lastSyncMs: number | null },
): string | null {
  if (s.state === "ok" || s.state === "partly_read") return null;
  const what =
    s.lastSyncMs === null
      ? "its findings may be absent or incomplete"
      : `its findings are from ${new Date(s.lastSyncMs).toISOString().slice(0, 10)} or older, or absent`;
  return `${label} ${SOURCE_STATE_TEXT[s.state]}: ${what}.`;
}

function wizWalkLine(walk: PostureBrief["coverage"]["wizOpenWalk"]): string | null {
  if (walk === "cut") {
    return "Wiz has more open issues than one sync reads: some are absent.";
  }
  return walk === "unknown"
    ? "It is not known whether the last Wiz sync read every open issue: some may be absent."
    : null;
}

/** `one` or `many` with the count before it, or no line for none. */
function counted(n: number, one: string, many: string): string | null {
  if (n === 0) return null;
  return n === 1 ? `1 ${one}` : `${String(n)} ${many}`;
}

type UnplacedBy = PostureBrief["coverage"]["awsUnplacedBy"];

const UNPLACED_REMEDY: Readonly<Record<Exclude<UnplacedBy, "project">, string>> = {
  name: "write the 12-digit id into `accounts`",
  asked_name: "ask for the account by its 12-digit id",
};

/** `what` is one of the service's findings, such as "GuardDuty threat". */
function unplacedLine(label: string, what: string, n: number, by: UnplacedBy): string | null {
  const remedy = by === "project" ? `${label} does not know Wiz projects` : UNPLACED_REMEDY[by];
  const [one, many] =
    by === "project"
      ? ["an account that `accounts` does not name", "accounts that `accounts` does not name"]
      : [
          "an account that is known only by its number",
          "accounts that are known only by their number",
        ];
  return counted(
    n,
    `open ${what} is in ${one}, so it may belong here and is not shown: ${remedy}.`,
    `open ${what}s are in ${many}, so they may belong here and are not shown: ${remedy}.`,
  );
}

export function postureDisclosures(b: Pick<PostureBrief, "coverage">): readonly Disclosure[] {
  const c = b.coverage;
  const lack = c.wizUnplacedLack;
  const lines = [
    ...c.sources.map((s) => sourceStateLine(POSTURE_SOURCE_LABELS[s.source], s)),
    awsRegionsLine(GUARDDUTY, c.guarddutyNotRead),
    awsRegionsLine(SECURITY_HUB, c.securityHubNotRead),
    wizWalkLine(c.wizOpenWalk),
    counted(
      c.wizUnplaced,
      `open Wiz finding has no ${lack}, so it may belong here and is not shown.`,
      `open Wiz findings have no ${lack}, so they may belong here and are not shown.`,
    ),
    unplacedLine("GuardDuty", "GuardDuty threat", c.guarddutyUnplaced, c.awsUnplacedBy),
    unplacedLine("Security Hub", "Security Hub finding", c.securityHubUnplaced, c.awsUnplacedBy),
    counted(
      c.uncheckedWorkloads,
      "workload was indexed without its security checks and is not judged.",
      "workloads were indexed without their security checks and are not judged.",
    ),
    counted(
      c.trivyUnplaced,
      "open Trivy misconfiguration is in a clone with no known repository, so it may belong here and is not shown.",
      "open Trivy misconfigurations are in clones with no known repository, so they may belong here and are not shown.",
    ),
    counted(
      c.reposNotRead.length,
      "repository was not read whole by the last Trivy scan: its findings may be old or absent.",
      "repositories were not read whole by the last Trivy scan: their findings may be old or absent.",
    ),
  ];
  return lines
    .filter((l) => l !== null)
    .map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}

/** What an empty list means. "No open risks" is said only when nothing kept a finding from being read. */
export function postureEmptyText(b: PostureBrief): string {
  const { minSeverity } = b.query;
  const level = minSeverity === "info" ? "" : ` at ${minSeverity} or above`;
  const below = b.belowSeverity === 0 ? "" : ` ${String(b.belowSeverity)} less severe not shown.`;
  if (postureDisclosures(b).length > 0) {
    return `Nothing found${level} in what could be read.${below}`;
  }
  const read = b.coverage.sources.map((s) => POSTURE_SOURCE_LABELS[s.source]).join(" and ");
  return `No open risks${level} in ${read}.${below}`;
}

const SAYS_NONE =
  /\b(?:no|zero|without)\b(?:\s+\w+){0,3}\s+(?:risks?|findings?|issues?|problems?)\b/i;

/**
 * What a rewritten `## Summary` may not do: turn an empty list into something else, or say that there is no risk while
 * something was not read. Returns what is wrong with it.
 */
export function postureSummaryViolations(b: PostureBrief, summary: string): string[] {
  const partial = postureDisclosures(b).length > 0;
  const out: string[] = [];
  if (partial && SAYS_NONE.test(summary)) out.push("the summary says there is no risk");
  if (b.total === 0 && partial && !summary.includes("in what could be read")) {
    out.push('the summary dropped "in what could be read"');
  }
  return out;
}
