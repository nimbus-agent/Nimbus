// The text of a security threat's record (Phase 12, I75). Ours but for the title, which is GuardDuty's and goes through
// the hardened link. It names no person, address or key: those are in `nimbus incident security`.

import { incidentIdFor } from "../../incident/incident-id.ts";
import type { IncidentRecordV1, TimeValue } from "../../incident/incident-record-types.ts";
import { plain, section, utcLabel } from "./incident-render.ts";
import { hardenedTitleLink } from "./render.ts";

const STATUS_WORDS: Readonly<Record<string, string>> = {
  open: "open",
  archived: "closed: archived in GuardDuty",
  gone: "closed: no longer in GuardDuty, which deletes a finding after 90 days",
  not_watched:
    "closed: no longer watched by Nimbus, because its Region or its detector is not read any more",
};

const at = (t: TimeValue, unknown: string): string => (t.ms === null ? unknown : utcLabel(t.ms));

function summary({ trigger: t }: IncidentRecordV1): string[] {
  const lines = [
    `- Source: Amazon GuardDuty, finding \`${plain(t.providerId)}\``,
    `- Severity: ${plain(t.severity ?? "not reported")}`,
    `- Status: ${STATUS_WORDS[t.statusRaw ?? ""] ?? t.status}`,
    `- Began: ${at(t.opened, "not recorded by GuardDuty")}`,
  ];
  if (t.status !== "closed") return lines;
  return [
    ...lines,
    `- Closed: ${at(t.closed, "at an unknown time")}, when Nimbus noticed`,
    "",
    "None of this means that the attack is over.",
  ];
}

export function renderThreatRecord(record: IncidentRecordV1): string {
  const { trigger, binding } = record;
  const service =
    binding.service === null
      ? "- Not known: the affected resource has no tag that names one of your services."
      : `- \`${plain(binding.service)}\`, from the tag on the affected resource`;
  const command = `nimbus incident security ${incidentIdFor(trigger.itemId)}`;
  return [
    `# Security threat ${hardenedTitleLink(trigger.title, trigger.url)}`,
    section("Summary", summary(record)),
    section("Service", [service]),
    section("What is known around it", [
      `- \`${command}\` shows the resource, the person, the addresses, the sign-ins and the changes around it.`,
    ]),
  ].join("\n\n");
}
