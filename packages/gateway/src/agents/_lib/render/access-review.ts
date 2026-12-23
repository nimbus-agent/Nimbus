// `nimbus access unused [<policy or principal>]`. No model rewrites it; the sections are reserved all the same (I31).

import { accessReviewDisclosures } from "../access-review-disclosures.ts";
import type {
  AccessEntryRow,
  AccessPolicyRow,
  AccessReviewBrief,
  PolicyVerdict,
} from "../access-review-types.ts";
import type { Cut } from "../supply-chain-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { isoDay, plural, renderGaps, renderLatency, reserved } from "./_shared.ts";
import { oktaReservedBlocks, oktaSummary } from "./access-review-okta.ts";

export const ACCESS_UNUSED_HEADING = "## Unused permissions";
export const ACCESS_NOT_JUDGED_HEADING = "## Not judged";
export const ACCESS_BOUNDS_HEADING = "## Before you remove one";

const permissions = (n: number): string => `${String(n)} ${plural(n, "permission")}`;
const policies = (n: number): string => (n === 1 ? "1 policy" : `${String(n)} policies`);

function more(list: Cut<unknown>): string[] {
  const left = list.total - list.rows.length;
  return left > 0 ? [`- and ${String(left)} more`] : [];
}

function entryLine(e: AccessEntryRow): string {
  const service = e.entry.split(":")[0] ?? "";
  const what = e.rule === "service" ? `anything of ${service}` : "it";
  const used =
    e.lastUsedAt === null
      ? `AWS recorded no use of ${what}`
      : `last use of ${what}: ${isoDay(e.lastUsedAt)}`;
  const condition = e.hasCondition ? ", with a condition" : "";
  return `- \`${e.entry}\` (statement ${String(e.statement)}${condition}): ${used}`;
}

const WHY_NOT: Readonly<Record<PolicyVerdict, string>> = {
  judged: "judged",
  waiting: "no use report of the last two days",
  unattached: "nobody has it",
  ignored: "you ignore it, or a user, role or group that has it",
  service_role: "a role AWS manages has it",
  group: "a group has it",
  boundary: "it is a permissions boundary",
  holders_unclear: "not everyone who has it is known",
  unreadable: "its text could not be read",
};

function holdersOf({ holders }: AccessPolicyRow): string {
  if (holders.total === 0) return "nobody has it";
  const left = holders.total - holders.rows.length;
  return `held by ${holders.rows.join(", ")}${left > 0 ? ` and ${String(left)} more` : ""}`;
}

function verdictOf(p: AccessPolicyRow, brief: AccessReviewBrief): string[] {
  if (p.state !== "judged") return [`Not judged: ${WHY_NOT[p.state]}.`];
  const unknown = p.unknown === 0 ? [] : [`${String(p.unknown)} more cannot be told.`];
  if (p.findings.total > 0) {
    return [...p.findings.rows.map(entryLine), ...more(p.findings), ...pad(unknown)];
  }
  if (p.early.total > 0 && p.dueAt !== null) {
    return [
      `Unused so far. It counts from ${isoDay(p.dueAt)}, when Nimbus has watched it for ${String(brief.unusedDays)} days:`,
      "",
      ...p.early.rows.map(entryLine),
      ...more(p.early),
      ...pad(unknown),
    ];
  }
  return ["Nothing here is known to be unused.", ...unknown];
}
const pad = (lines: readonly string[]): string[] => (lines.length === 0 ? [] : ["", ...lines]);

function policyBlock(p: AccessPolicyRow, brief: AccessReviewBrief): string {
  return [
    `### ${p.name}`,
    "",
    `${p.kind === "managed" ? "Managed" : "Inline"} policy, ${holdersOf(p)}.`,
    "",
    ...verdictOf(p, brief),
  ].join("\n");
}

function unusedBlock(brief: AccessReviewBrief): string {
  const { rows, total } = brief.policies;
  const none =
    brief.query.target === null || brief.inventory !== "fresh"
      ? "None known."
      : "It holds no inline or customer-managed policy.";
  const where =
    brief.totals.findings === 0 || brief.terraformRepo === null
      ? []
      : [`The Terraform of this account: ${brief.terraformRepo}.`];
  const left = total - rows.length;
  return [
    ACCESS_UNUSED_HEADING,
    ...(rows.length === 0 ? [none] : rows.map((p) => policyBlock(p, brief))),
    ...(left > 0 ? [`And ${policies(left)} more.`] : []),
    ...where,
  ].join("\n\n");
}

function notJudgedBlock(brief: AccessReviewBrief): string | null {
  const { judged: _judged, ...others } = brief.totals.states;
  const lines = Object.entries(others).map(
    ([state, n]) => `- ${policies(n)}: ${WHY_NOT[state as PolicyVerdict]}`,
  );
  if (brief.query.target !== null || lines.length === 0) return null;
  const { rows } = brief.unattached;
  return [
    ACCESS_NOT_JUDGED_HEADING,
    "",
    ...lines,
    ...(rows.length === 0
      ? []
      : ["", `Nobody has: ${rows.join(", ")}${more(brief.unattached).length > 0 ? ", …" : ""}.`]),
  ].join("\n");
}

function boundsBlock(brief: AccessReviewBrief): string | null {
  if (brief.totals.findings + brief.totals.early === 0) return null;
  return [
    ACCESS_BOUNDS_HEADING,
    "",
    `- A job that runs once a quarter or once a year looks unused after ${String(brief.unusedDays)} days.`,
    "- A denied attempt counts as use, and what AWS records can be four hours behind.",
    "- An action AWS does not track, and a pattern while its service is in use, is never listed here.",
  ].join("\n");
}

export function accessReviewReservedBlocks(
  brief: AccessReviewBrief,
): readonly { heading: string; markdown: string }[] {
  const aws = [
    { heading: ACCESS_UNUSED_HEADING, markdown: unusedBlock(brief) },
    { heading: ACCESS_NOT_JUDGED_HEADING, markdown: notJudgedBlock(brief) },
    { heading: ACCESS_BOUNDS_HEADING, markdown: boundsBlock(brief) },
  ];
  return [
    ...(brief.aws ? aws : []),
    ...oktaReservedBlocks(brief.okta, brief.query.target !== null),
  ].flatMap(({ heading, markdown }) => (markdown === null ? [] : [{ heading, markdown }]));
}

function awsSummary(brief: AccessReviewBrief): string {
  const { totals, unusedDays } = brief;
  const days = `${String(unusedDays)} days`;
  const said = [
    totals.findings === 0
      ? `No permission is known to be unused for ${days}.`
      : `${permissions(totals.findings)} in ${policies(totals.withFindings)} unused for ${days} or more.`,
    totals.firstDueAt === null
      ? null
      : `${permissions(totals.early)} unused so far; the first can count from ${isoDay(totals.firstDueAt)}.`,
    totals.unknown === 0 ? null : `${permissions(totals.unknown)} cannot be told.`,
  ].filter((l) => l !== null);
  return brief.inventory === "fresh" ? said.join(" ") : "Nothing can be said now.";
}

function summaryBlock(brief: AccessReviewBrief): string {
  return [
    "## Summary",
    ...(brief.aws ? [awsSummary(brief)] : []),
    ...(brief.okta === null ? [] : [oktaSummary(brief.okta, brief.unusedDays)]),
  ].join("\n\n");
}

function titleOf({ aws, account, okta, query }: AccessReviewBrief): string {
  const parts = [
    aws ? `AWS account${account === null ? "" : ` ${account}`}` : null,
    okta === null ? null : "Okta",
    query.target,
  ];
  return `# Unused access · ${parts.filter((p) => p !== null).join(" · ")}`;
}

export function renderAccessReview(brief: AccessReviewBrief, opts?: RenderOpts): string {
  return [
    titleOf(brief),
    ...accessReviewDisclosures(brief).map((d) => d.line),
    summaryBlock(brief),
    ...accessReviewReservedBlocks(brief).map((b) => reserved(b.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts).trim(),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
