import { listed, type SecurityIncidentBrief } from "../security-incident-types.ts";

const AT = Date.parse("2026-12-01T00:00:00Z");
/** A documentation address (RFC 5737). */
const ADDRESS = "192.0.2.1";

/** A security incident brief with one row in every section and a gap note. */
export function buildSecurityIncidentFixture(
  over: Partial<SecurityIncidentBrief> = {},
): SecurityIncidentBrief {
  return {
    kind: "security_incident",
    agentVersion: 1,
    generatedAt: AT,
    latencyMs: 0,
    gaps: [{ category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL", remediation: "x" }],
    query: { id: "pagerduty:P1", sinceMs: 86_400_000 },
    incident: {
      source: "pagerduty",
      ref: "pagerduty:P1",
      title: "Strange logins",
      severity: "P1",
      status: "triggered",
      startedAt: AT,
      startKnown: true,
      endedAt: null,
    },
    window: { from: AT - 86_400_000, to: AT },
    indicators: listed([{ kind: "ip", value: ADDRESS, seenIn: ["okta"], count: 1 }]),
    internalAddresses: listed([]),
    signInEvents: listed([
      {
        at: AT,
        type: "user.session.start",
        result: "FAILURE",
        reason: null,
        account: "dana@acme.example",
        ip: ADDRESS,
        from: null,
        proxy: false,
        threatSuspected: false,
        own: false,
      },
    ]),
    services: { ...listed([{ id: "pay", owners: ["team-a"] }]), state: "known", unmatched: [] },
    exposed: listed([
      {
        id: "wiz:1",
        title: "Public bucket",
        severity: "high",
        kind: "toxic combination",
        resource: "bucket-1",
        service: "pay",
      },
    ]),
    deploys: listed([
      {
        service: "pay",
        environment: "prod",
        sha: "abc123",
        startedAt: AT,
        conclusion: "success",
        critical: 1,
        high: 0,
      },
    ]),
    runbooks: { ...listed(["restart"]), refusedFiles: 0 },
    record: { id: "inc_1", status: "open" },
    deployCheck: { deployments: 0, read: [], unread: [] },
    accountsNotNamed: 0,
    commands: ["nimbus incident show inc_1"],
    coverage: {
      sources: [{ source: "okta", state: "ok", lastSyncMs: AT, cut: false }],
      guarddutyNotRead: [],
      eventsExpired: false,
    },
    ...over,
  };
}
