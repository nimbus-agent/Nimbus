// The security brief's interleaved disclosures (I31): a scanner whose connector is not connected
// contributes no findings, and the brief says so above its first section, as it does where GitHub's own
// alerts or Security Hub were not all read. The renderer and `brief-contract.ts` both call `securityDisclosures`, so the guard can neither require a sentence the
// brief never rendered nor miss one it did.

import { sourceLabel } from "../../security/findings/rank.ts";
import { awsRegionsLine } from "./aws-security-coverage.ts";
import type { Disclosure } from "./brief-disclosures.ts";
import { githubUnreadSentence } from "./github-alert-words.ts";
import { sourceStateLine } from "./posture-disclosures.ts";
import type { SecurityBrief } from "./security-types.ts";
import { SECURITY_HUB } from "./securityhub-coverage.ts";

export function securityDisclosures(brief: Pick<SecurityBrief, "coverage">): readonly Disclosure[] {
  const absent = brief.coverage.sources
    .filter((s) => !s.connected && s.source !== "securityhub")
    .map((s) => `${sourceLabel(s.source)} is not connected: its findings are absent.`);
  const unread = githubUnreadSentence(brief.coverage.github);
  const hub = brief.coverage.securityHub;
  const hubLines =
    hub === null
      ? []
      : [sourceStateLine(SECURITY_HUB.label, hub), awsRegionsLine(SECURITY_HUB, hub.notRead)];
  const lines = [...absent, unread, ...hubLines].filter((l) => l !== null);
  return lines.map((text) => ({
    scope: { kind: "preamble" },
    line: `_${text}_`,
    anchors: [text],
  }));
}
