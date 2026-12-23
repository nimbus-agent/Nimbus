// The Okta blocks of `nimbus access unused` (I74).

import type { OktaAccessPart, OktaAppRow, OktaPersonRow } from "../access-review-types.ts";
import type { Cut } from "../supply-chain-types.ts";
import { isoDay, plural } from "./_shared.ts";

export const OKTA_UNUSED_HEADING = "## Unused Okta applications";
export const OKTA_BOUNDS_HEADING = "## Before you remove a person";

const DAY_MS = 86_400_000;
const people = (n: number): string => (n === 1 ? "1 person" : `${String(n)} people`);
const apps = (n: number): string => `${String(n)} ${plural(n, "application")}`;

const THROUGH: Readonly<Record<OktaPersonRow["through"], string>> = {
  direct: "assigned directly",
  group: "through a group",
  unknown: "how they were assigned is not known",
};

function personLine(p: OktaPersonRow, coveredFrom: number | null): string {
  const seen =
    p.lastUsedOn === null
      ? `no sign-in since ${isoDay(coveredFrom ?? 0)}`
      : `last sign-in ${isoDay(p.lastUsedOn * DAY_MS)}`;
  const due = p.dueAt === null ? "" : `; counts from ${isoDay(p.dueAt)}`;
  return `- ${p.name} (${THROUGH[p.through]}): ${seen}${due}`;
}

function peopleLines(list: Cut<OktaPersonRow>, coveredFrom: number | null): string[] {
  const left = list.total - list.rows.length;
  return [
    ...list.rows.map((p) => personLine(p, coveredFrom)),
    ...(left > 0 ? [`- and ${String(left)} more`] : []),
  ];
}

const WHY_NOT: Readonly<Record<Exclude<OktaAppRow["state"], "judged">, string>> = {
  held_back: "it holds a planted decoy",
  ignored: "you ignore it",
  waiting: "its assignments were not read whole in the last two days",
};

function appBlock(a: OktaAppRow, okta: OktaAccessPart, asked: boolean): string {
  if (a.state !== "judged") return `### ${a.label}\n\nNot judged: ${WHY_NOT[a.state]}.`;
  const others = [
    a.used === 0 ? null : `${people(a.used)} signed in.`,
    a.notJudged === 0
      ? null
      : `${people(a.notJudged)} not judged: ignored, or not active in the application.`,
  ].filter((l) => l !== null);
  const early = asked && a.early.total > 0 ? peopleLines(a.early, okta.coveredFrom) : [];
  return [
    `### ${a.label}`,
    a.unused.total === 0
      ? "Nobody here is known not to use it."
      : peopleLines(a.unused, okta.coveredFrom).join("\n"),
    ...(early.length === 0 ? [] : ["Unused so far:", early.join("\n")]),
    ...(others.length === 0 ? [] : [others.join(" ")]),
  ].join("\n\n");
}

function unusedBlock(okta: OktaAccessPart, asked: boolean): string {
  const { rows, total } = okta.apps;
  const left = total - rows.length;
  return [
    OKTA_UNUSED_HEADING,
    ...(rows.length === 0 ? ["None known."] : rows.map((a) => appBlock(a, okta, asked))),
    ...(left > 0 ? [`And ${apps(left)} more.`] : []),
    ...(okta.totals.unused === 0
      ? []
      : [
          "Remove a person in Okta: Applications, the application, Assignments. For one who has it through a group, take them out of the group; that takes away everything else the group gives.",
        ]),
  ].join("\n\n");
}

function boundsBlock(okta: OktaAccessPart): string | null {
  if (okta.totals.unused + okta.totals.early === 0) return null;
  return [
    OKTA_BOUNDS_HEADING,
    "",
    "- Okta sees a sign-in, not the work after it: an application that keeps people signed in for weeks looks unused.",
    "- A password or a token of the application itself, or another sign-in service, does not show in Okta.",
    "- Something done once a quarter or once a year looks unused too.",
  ].join("\n");
}

export function oktaReservedBlocks(
  okta: OktaAccessPart | null,
  asked: boolean,
): readonly { heading: string; markdown: string | null }[] {
  if (okta === null) return [];
  return [
    { heading: OKTA_UNUSED_HEADING, markdown: unusedBlock(okta, asked) },
    { heading: OKTA_BOUNDS_HEADING, markdown: boundsBlock(okta) },
  ];
}

export function oktaSummary(okta: OktaAccessPart, unusedDays: number): string {
  if (okta.data !== "fresh") return "Okta: nothing can be said now.";
  const { totals, otherApps } = okta;
  const said = [
    totals.unused === 0
      ? `Okta: nobody is known to have left an application unused for ${String(unusedDays)} days.`
      : `Okta: ${String(totals.unused)} ${plural(totals.unused, "assignment")} in ${apps(totals.withUnused)} unused for ${String(unusedDays)} days or more.`,
    totals.firstDueAt === null
      ? null
      : `${String(totals.early)} unused so far; the first can count from ${isoDay(totals.firstDueAt)}.`,
    otherApps === 0
      ? null
      : `${apps(otherApps)} not judged: only SAML and WS-Federation sign-ins all pass through Okta.`,
  ];
  return said.filter((l) => l !== null).join(" ");
}
