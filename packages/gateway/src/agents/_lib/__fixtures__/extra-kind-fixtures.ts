// Fixtures for the brief kinds the reserved-sections coverage test does not build inline: the
// incident record kinds, the excellence brief (Phase 8 S6), the security brief and the deps-update brief (Phase 12).

import { buildRecordKindFixtures } from "../../../incident/__fixtures__/data-brief.ts";
import type { ExcellenceBrief } from "../excellence-types.ts";
import type { SecurityBrief, SecurityFindingLine } from "../security-types.ts";
import { buildAccessReviewFixture } from "./access-review-fixture.ts";
import { buildDepsUpdateFixture } from "./deps-brief-fixture.ts";
import { buildPostureFixture } from "./posture-seed.ts";
import { buildSecurityIncidentFixture } from "./security-incident-fixture.ts";
import { buildSupplyChainFixture } from "./supply-chain-seed.ts";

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
  security: { ok: true, value: [{ id: "pay", kind: "no_scanner_data" }] },
};

export const SECURITY_LINE: SecurityFindingLine = {
  groupKey: "cve-2024-1|lodash|github:acme/pay",
  itemIds: ["snyk:SNYK-JS-1"],
  title: "Prototype pollution in lodash",
  severity: "high",
  kind: "vuln",
  sources: ["snyk"],
  score: 70,
  reason: "high · reported by Snyk · open 64 days · fix in 4.17.21",
  repoUrn: "github:acme/pay",
  services: ["pay"],
  sharedRepo: false,
  owners: ["team-a"],
  place: null,
  fileOwner: null,
  packageKey: "npm:lodash",
  fixedVersion: "4.17.21",
  status: "open",
};

/** A security brief with one finding, one disconnected scanner and a gap note. */
export function buildSecurityFixture(over: Partial<SecurityBrief> = {}): SecurityBrief {
  return {
    kind: "security",
    agentVersion: 1,
    generatedAt: 0,
    latencyMs: 0,
    gaps: [{ category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL", remediation: "x" }],
    query: {
      scope: { kind: "all" },
      repos: [],
      minSeverity: "info",
      limit: 20,
      includeSuppressed: false,
    },
    top: [SECURITY_LINE],
    totalOpen: 1,
    attribution: { openRepos: 1, unclaimed: { findings: 0, repos: 0 } },
    topTotal: 1,
    byService: [
      {
        serviceId: "pay",
        inScope: true,
        counts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      },
    ],
    fixableNow: { count: 1, top: [SECURITY_LINE] },
    unattributed: { count: 0, leftOut: 0, top: [] },
    coverage: {
      sources: [
        { source: "snyk", connected: true, lastSyncMs: 86_400_000 },
        { source: "semgrep", connected: false, lastSyncMs: null },
      ],
      reposWithoutFindings: [],
      github: null,
      securityHub: null,
    },
    ...over,
  };
}

export function buildExtraKindFixtures() {
  return {
    ...buildRecordKindFixtures(),
    excellence: EXCELLENCE,
    security: buildSecurityFixture(),
    supply_chain: buildSupplyChainFixture(),
    posture: buildPostureFixture(),
    security_incident: buildSecurityIncidentFixture(),
    access_review: buildAccessReviewFixture(),
    deps_update: buildDepsUpdateFixture(),
  };
}
