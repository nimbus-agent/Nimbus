// The security brief's interleaved disclosures (I31): a scanner whose connector is not connected
// contributes no findings, and the brief says so above its first section. The renderer and
// `brief-contract.ts` both call `securityDisclosures`, so the guard can neither require a sentence the
// brief never rendered nor miss one it did.

import { sourceLabel } from "../../security/findings/rank.ts";
import type { Disclosure } from "./brief-disclosures.ts";
import type { SecurityBrief } from "./security-types.ts";

export function securityDisclosures(brief: Pick<SecurityBrief, "coverage">): readonly Disclosure[] {
  return brief.coverage.sources
    .filter((s) => !s.connected)
    .map((s) => {
      const text = `${sourceLabel(s.source)} is not connected: its findings are absent.`;
      return { scope: { kind: "preamble" }, line: `_${text}_`, anchors: [text] };
    });
}
