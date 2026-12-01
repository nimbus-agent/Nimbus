// Fixtures for the brief kinds the reserved-sections coverage test does not build inline: the
// incident record kinds, and the excellence brief (Phase 8 S6).

import { buildRecordKindFixtures } from "../../../incident/__fixtures__/data-brief.ts";
import type { ExcellenceBrief } from "../excellence-types.ts";

const EXCELLENCE: ExcellenceBrief = {
  kind: "excellence",
  agentVersion: 1,
  generatedAt: 0,
  latencyMs: 0,
  gaps: [{ category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL", remediation: "x" }],
  query: { service: null, team: null, windowDays: 30 },
  services: [{ id: "pay", declared: true, owners: [] }],
  change: { ok: true, value: { rows: [{ id: "pay", kind: "quiet" }], top: [] } },
  dora: { ok: true, value: [] },
  flags: { ok: true, value: { kind: "unbound" } },
  incidents: { ok: false, reason: "no incident data" },
};

export function buildExtraKindFixtures() {
  return { ...buildRecordKindFixtures(), excellence: EXCELLENCE };
}
