/** Deterministic ranking of finding groups for the `nimbus security` brief (Phase 12). */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { FindingGroup } from "./finding-query.ts";
import { SEVERITY_RANK } from "./finding-query.ts";
import type { FindingSeverity, FindingSource } from "./normalize.ts";

export const SEVERITY_WEIGHT: Readonly<Record<FindingSeverity, number>> = {
  critical: 10,
  high: 6,
  medium: 3,
  low: 1,
  info: 0,
};
export const EXPLOIT_FACTOR = 1.5;
export const LOW_CONFIDENCE_FACTOR = 0.6;
export const AGE_SATURATION_DAYS = 90;
export const CORROBORATION_FACTOR = 1.25;
const DAY_MS = 86_400_000;

export type RankedGroup = {
  readonly group: FindingGroup;
  readonly score: number;
  readonly daysOpen: number;
  readonly exploit: boolean;
  readonly lowConfidence: boolean;
  readonly corroborated: boolean;
  readonly fixedVersion: string | null;
  readonly status: "open" | "suppressed";
};

const SOURCE_LABELS: Readonly<Record<FindingSource, string>> = {
  snyk: "Snyk",
  semgrep: "Semgrep",
  sonarqube: "SonarQube",
  wiz: "Wiz",
  trivy: "Trivy",
  gitguardian: "GitGuardian",
  github_security: "GitHub",
  securityhub: "Security Hub",
};

export function sourceLabel(s: FindingSource): string {
  return SOURCE_LABELS[s];
}

// The exploit factor wins over the low-confidence factor.
function confidenceFactorOf(exploit: boolean, lowConfidence: boolean): number {
  if (exploit) return EXPLOIT_FACTOR;
  return lowConfidence ? LOW_CONFIDENCE_FACTOR : 1;
}

function rankOne(group: FindingGroup, now: number): RankedGroup {
  const daysOpen = Math.max(0, Math.floor((now - group.firstSeen) / DAY_MS));
  const exploit = group.members.some((m) => m.exploitSignal !== null);
  const lowConfidence =
    group.members.length > 0 && group.members.every((m) => m.confidence === "low");
  const corroborated = group.sources.length >= 2;
  const confidenceFactor = confidenceFactorOf(exploit, lowConfidence);
  const age = 1 + Math.min(daysOpen, AGE_SATURATION_DAYS) / AGE_SATURATION_DAYS;
  // Rounded once: two products that are equal in exact arithmetic can differ in the last float bit,
  // which would skip the severity and first_seen tie breaks.
  const score =
    Math.round(
      SEVERITY_WEIGHT[group.severity] *
        confidenceFactor *
        age *
        (corroborated ? CORROBORATION_FACTOR : 1) *
        1e6,
    ) / 1e6;
  return {
    group,
    score,
    daysOpen,
    exploit,
    lowConfidence,
    corroborated,
    fixedVersion: group.members.find((m) => m.fixedVersion !== null)?.fixedVersion ?? null,
    status:
      group.members.length > 0 && group.members.every((m) => m.status === "suppressed")
        ? "suppressed"
        : "open",
  };
}

function compareRanked(a: RankedGroup, b: RankedGroup): number {
  return (
    b.score - a.score ||
    SEVERITY_RANK[b.group.severity] - SEVERITY_RANK[a.group.severity] ||
    a.group.firstSeen - b.group.firstSeen ||
    codeUnitCompare(a.group.members[0]?.itemId ?? "", b.group.members[0]?.itemId ?? "") ||
    codeUnitCompare(a.group.groupKey, b.group.groupKey)
  );
}

export function rankGroups(groups: readonly FindingGroup[], now: number): RankedGroup[] {
  return groups.map((g) => rankOne(g, now)).sort(compareRanked);
}
