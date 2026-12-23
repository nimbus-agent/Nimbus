// One `access_review` brief with something in every section, for the tests that go over all brief kinds.
import type { AccessReviewBrief } from "../access-review-types.ts";

const AT = Date.parse("2026-12-20T08:00:00Z");

export function buildAccessReviewFixture(): AccessReviewBrief {
  const none = { rows: [], total: 0 };
  const entry = {
    entry: "s3:PutObject",
    statement: 1,
    rule: "service" as const,
    lastUsedAt: null,
    hasCondition: false,
  };
  return {
    kind: "access_review",
    agentVersion: 1,
    generatedAt: AT,
    latencyMs: 0,
    gaps: [{ category: "missing_connector", detail: "GAP-DETAIL-SENTINEL" }],
    query: { target: null },
    aws: true,
    okta: null,
    syncProblem: "The read of AWS is paused.",
    account: "123456789012",
    unusedDays: 30,
    inventory: "fresh",
    inventoryAt: AT,
    untrackedRegions: [],
    terraformRepo: null,
    policies: {
      rows: [
        {
          name: "deploy",
          key: "arn:aws:iam::123456789012:policy/deploy",
          kind: "managed",
          state: "judged",
          holders: { rows: ["role app"], total: 1 },
          findings: { rows: [entry], total: 1 },
          early: none,
          dueAt: null,
          unknown: 0,
        },
      ],
      total: 1,
    },
    unattached: none,
    totals: {
      policies: 2,
      withFindings: 1,
      findings: 1,
      early: 0,
      firstDueAt: null,
      unknown: 0,
      states: { judged: 1, group: 1 },
    },
  };
}
