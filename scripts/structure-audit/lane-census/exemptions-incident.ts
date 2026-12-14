// The `incident` item type exemptions of the index lane-coverage gate, split out of `exemptions.ts`
// (file size). PagerDuty was the only writer of type `incident`; GitGuardian (Phase 12 slice 4) now
// writes it too, so a read scoped by `type = 'incident'` is "partial" for every PagerDuty-only key.
import type { LaneExemption } from "./exemption-types.ts";

const PAGERDUTY_ONLY_SQL =
  "The statement also filters `i.service = 'pagerduty'`, which the census does not read: it scopes by item type alone, and GitGuardian incident items (Phase 12 slice 4) share the type `incident`. No GitGuardian row reaches this read.";

export const INCIDENT_LANE_EXEMPTIONS: readonly LaneExemption[] = [
  {
    file: "packages/gateway/src/metrics/dora.ts",
    key: "opened_at_ms",
    category: "by-design",
    reads: 3,
    reason: `The PagerDuty incident queries (the MTTR window and the attribution query) read opened_at_ms. ${PAGERDUTY_ONLY_SQL}`,
  },
  {
    file: "packages/gateway/src/metrics/dora.ts",
    key: "pagerduty_service_id",
    category: "by-design",
    reads: 1,
    reason: `The attribution query binds incidents to a configured PagerDuty service. ${PAGERDUTY_ONLY_SQL}`,
  },
  {
    file: "packages/gateway/src/agents/_lib/oncall-queries.ts",
    key: "pagerduty_service_id",
    category: "by-design",
    reads: 2,
    reason: `The on-call incident queries select by PagerDuty service id. ${PAGERDUTY_ONLY_SQL}`,
  },
  {
    file: "packages/gateway/src/graph/graph-populator.ts",
    key: "resolved_by_email",
    category: "by-design",
    reads: 1,
    reason:
      "syncIncidentPersonEdges runs for every `incident` item, GitGuardian's included (Phase 12 slice 4). A GitGuardian incident carries no resolver email, so linkActorToEntity skips it (usableActorEmail null) and the incident gets no `resolves` edge, the same handled state as an unresolved PagerDuty incident.",
  },
];
