// What kept the access review from being whole or fresh, said above `## Summary` (I31). The renderer and
// `brief-contract.ts` both call `accessReviewDisclosures`.
import type { AccessReviewBrief } from "./access-review-types.ts";
import type { Disclosure } from "./brief-disclosures.ts";

function inventoryLine({ inventory, inventoryAt }: AccessReviewBrief): string | null {
  if (inventoryAt === null) {
    return "What IAM grants has not been read whole yet: nothing below is known.";
  }
  if (inventory === "fresh") return null;
  const day = new Date(inventoryAt).toISOString().slice(0, 10);
  return `What IAM grants was last read whole on ${day}. That is too old to call anything unused.`;
}

function regionsLine({ inventory, untrackedRegions: on, unusedDays }: AccessReviewBrief) {
  if (inventory !== "fresh" || on.length === 0) return null;
  return `AWS records no use in ${on.join(", ")}, and this account has it switched on. A use there would not be seen, so nothing is called unused. The ${String(unusedDays)} days count from the first read that finds no such Region on.`;
}

export function accessReviewDisclosures(brief: AccessReviewBrief): readonly Disclosure[] {
  return [brief.syncProblem, inventoryLine(brief), regionsLine(brief)]
    .filter((l) => l !== null)
    .map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
