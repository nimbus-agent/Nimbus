// What kept the security incident brief from being whole, said above `## Summary` (I31). The renderer and
// `brief-contract.ts` both call `securityIncidentDisclosures`.

import { awsRegionsLine } from "./aws-security-coverage.ts";
import type { Disclosure } from "./brief-disclosures.ts";
import { GUARDDUTY } from "./guardduty-coverage.ts";
import { SOURCE_STATE_TEXT } from "./posture-disclosures.ts";
import type { SecurityIncidentBrief, SecurityIncidentSource } from "./security-incident-types.ts";

export const INCIDENT_SOURCE_LABELS: Readonly<Record<SecurityIncidentSource, string>> = {
  firehydrant: "FireHydrant",
  pagerduty: "PagerDuty",
  jira: "Jira Service Management",
  wiz: "Wiz",
  guardduty: "GuardDuty",
  gitguardian: "GitGuardian",
  okta: "Okta",
};

function sourceLines(s: SecurityIncidentBrief["coverage"]["sources"][number]): string[] {
  const name = INCIDENT_SOURCE_LABELS[s.source];
  const out: string[] = [];
  if (s.state !== "ok" && s.state !== "partly_read") {
    const what =
      s.lastSyncMs === null
        ? "what it knows is absent"
        : `what it says is from ${new Date(s.lastSyncMs).toISOString().slice(0, 10)} or older, or absent`;
    out.push(`${name} ${SOURCE_STATE_TEXT[s.state]}: ${what}.`);
  }
  if (s.cut === "unknown") {
    out.push(
      `Nimbus cannot tell whether the last read of ${name} was whole: some of it may be absent.`,
    );
  }
  if (s.cut === true)
    out.push(`The last read of ${name} stopped with more to read: some of it is absent.`);
  return out;
}

export function securityIncidentDisclosures(b: SecurityIncidentBrief): readonly Disclosure[] {
  const lines = b.coverage.sources.flatMap(sourceLines);
  const regions = awsRegionsLine(GUARDDUTY, b.coverage.guarddutyNotRead);
  if (regions !== null) lines.push(regions);
  if (!b.incident.startKnown) {
    lines.push("The source gives no start time: the last change of the item stands in for it.");
  }
  if (b.coverage.eventsExpired) {
    lines.push(
      "Part of this window is more than 90 days ago: Okta events from then are no longer kept.",
    );
  }
  return lines.map((l) => ({ scope: { kind: "preamble" }, line: `_${l}_`, anchors: [l] }));
}
