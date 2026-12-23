// What kept the access review from being whole or fresh, said above `## Summary` (I31). The renderer and
// `brief-contract.ts` both call `accessReviewDisclosures`.
import type { AccessReviewBrief, OktaAccessPart } from "./access-review-types.ts";
import type { Disclosure } from "./brief-disclosures.ts";

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

function inventoryLine({ inventory, inventoryAt }: AccessReviewBrief): string | null {
  if (inventoryAt === null) {
    return "What IAM grants has not been read whole yet: nothing below is known.";
  }
  if (inventory === "fresh") return null;
  return `What IAM grants was last read whole on ${dayOf(inventoryAt)}. That is too old to call anything unused.`;
}

/** What kept the Okta part from being whole or fresh. */
function oktaLines(okta: OktaAccessPart): readonly string[] {
  const { data, readTo, coveredFrom, ignoredNothing } = okta;
  const more = ignoredNothing.total - ignoredNothing.rows.length;
  const lines = [
    okta.syncProblem,
    data === "none"
      ? "Okta's applications and sign-ins have not been read yet: nothing about them is known."
      : null,
    data === "stale"
      ? `Okta was last read whole up to ${dayOf(readTo ?? 0)} at best. That is too old to call anything unused.`
      : null,
    data === "silent"
      ? `Okta's log shows no sign-in to any application since ${dayOf(coveredFrom ?? 0)}. That says more about the log than about the people, so nobody is called unused.`
      : null,
    ignoredNothing.total === 0
      ? null
      : `okta_ignore names nothing here: ${ignoredNothing.rows.join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}. A person is listed under their name in each application, which can differ from the Okta login.`,
  ];
  return lines.filter((l) => l !== null);
}

function regionsLine({ inventory, untrackedRegions: on, unusedDays }: AccessReviewBrief) {
  if (inventory !== "fresh" || on.length === 0) return null;
  return `AWS records no use in ${on.join(", ")}, and this account has it switched on. A use there would not be seen, so nothing is called unused. The ${String(unusedDays)} days count from the first read that finds no such Region on.`;
}

export function accessReviewDisclosures(brief: AccessReviewBrief): readonly Disclosure[] {
  const aws = brief.aws ? [brief.syncProblem, inventoryLine(brief), regionsLine(brief)] : [];
  const okta = brief.okta === null ? [] : oktaLines(brief.okta);
  return [...aws, ...okta]
    .filter((l) => l !== null)
    .map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
