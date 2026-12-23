// What kept the supply-chain brief from being whole or fresh, said above `## Summary` (I31). The renderer and
// `brief-contract.ts` both call `supplyChainDisclosures`.
import type { Disclosure } from "./brief-disclosures.ts";
import type { SupplyChainBrief, SupplyChainPart } from "./supply-chain-types.ts";

const STALE_MS = 48 * 3_600_000;

function partLine(part: SupplyChainPart, now: number): string[] {
  if (part.readAt === null) {
    return [`${part.repo} has not been read yet: nothing below is known about it.`];
  }
  if (now - part.readAt <= STALE_MS) return [];
  const day = new Date(part.readAt).toISOString().slice(0, 10);
  return [`${part.repo} was last read on ${day}: what follows may be out of date.`];
}

export function supplyChainDisclosures(brief: SupplyChainBrief): readonly Disclosure[] {
  const lines = [
    ...(brief.syncProblem === null ? [] : [brief.syncProblem]),
    ...brief.parts.flatMap((p) => partLine(p, brief.generatedAt)),
  ];
  return lines.map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
