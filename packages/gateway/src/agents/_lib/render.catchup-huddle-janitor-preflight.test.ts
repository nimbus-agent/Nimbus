import { describe, expect, test } from "bun:test";
import type { CatchupBrief, HuddleBrief, JanitorBrief, PreflightBrief } from "./findings.ts";
import { renderCatchup, renderHuddle, renderJanitor, renderPreflight } from "./render.ts";
import type { BriefMetaKeys } from "./testing/render.test-helpers.ts";

const CATCHUP_BASE: Pick<CatchupBrief, BriefMetaKeys> = {
  kind: "catchup",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 12_400,
};

describe("renderCatchup", () => {
  test("full-coverage fixture: per-service sections, items with relevance reasons, no Gaps", () => {
    const brief: CatchupBrief = {
      ...CATCHUP_BASE,
      gaps: [],
      query: { sinceMs: 3 * 24 * 60 * 60 * 1000 },
      selfPersonId: "person-alice",
      involvement: {
        ownedServices: ["github"],
        activeRepos: ["acme/payment"],
        incidentServices: ["pagerduty"],
        collaboratorPersonIds: ["person-bob"],
      },
      sections: [
        {
          serviceId: "github",
          totalItemsInWindow: 14,
          items: [
            {
              itemId: "github:acme/payment#501",
              title: "fix retry backoff in payment-service",
              modifiedAt: 1_699_900_000_000,
              relevanceScore: 0.92,
              relevanceReasons: ["owned_service:github", "active_repo:acme/payment"],
            },
            {
              itemId: "github:acme/payment#502",
              title: "bump deps",
              modifiedAt: 1_699_800_000_000,
              relevanceScore: 0.41,
              relevanceReasons: ["active_repo:acme/payment"],
            },
          ],
        },
        {
          serviceId: "pagerduty",
          totalItemsInWindow: 2,
          items: [
            {
              itemId: "pagerduty:incident/PXYZ",
              title: "Payment Service Latency Spike",
              modifiedAt: 1_699_950_000_000,
              relevanceScore: 0.72,
              relevanceReasons: ["incident_service:pagerduty"],
            },
          ],
        },
      ],
    };
    const md = renderCatchup(brief);
    expect(md).toContain("# Catchup");
    expect(md).toContain("## github");
    expect(md).toContain("(14 items in window)");
    expect(md).toContain("fix retry backoff in payment-service");
    expect(md).toContain("owned_service:github");
    expect(md).toContain("## pagerduty");
    expect(md).toContain("Payment Service Latency Spike");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 12.4 s_");
  });

  test("sparse fixture: missing_user_identity gap rendered with remediation", () => {
    const brief: CatchupBrief = {
      ...CATCHUP_BASE,
      gaps: [
        {
          category: "missing_user_identity",
          detail:
            "Could not resolve the current user — no override / git email / OS username matched a known person.",
          remediation:
            "Set `[user] me_person_id` in your active profile's nimbus.toml, or run `nimbus people search <you>` to find your person id.",
        },
      ],
      query: { sinceMs: 3 * 24 * 60 * 60 * 1000 },
      selfPersonId: null,
      involvement: {
        ownedServices: [],
        activeRepos: [],
        incidentServices: [],
        collaboratorPersonIds: [],
      },
      sections: [],
    };
    const md = renderCatchup(brief);
    expect(md).toContain("# Catchup");
    expect(md).toContain("_no activity in the requested window_");
    expect(md).toContain("## Gaps");
    expect(md).toContain("Could not resolve the current user");
    expect(md).toContain("nimbus people search");
  });

  test("renderCatchup is deterministic across two calls with the same brief", () => {
    const brief: CatchupBrief = {
      ...CATCHUP_BASE,
      gaps: [],
      query: { sinceMs: 1_000 },
      selfPersonId: "person-x",
      involvement: {
        ownedServices: [],
        activeRepos: [],
        incidentServices: [],
        collaboratorPersonIds: [],
      },
      sections: [],
    };
    expect(renderCatchup(brief)).toBe(renderCatchup(brief));
  });

  test("section header lists item count and orders items by relevance descending", () => {
    const brief: CatchupBrief = {
      ...CATCHUP_BASE,
      gaps: [],
      query: { sinceMs: 1_000 },
      selfPersonId: "p",
      involvement: {
        ownedServices: [],
        activeRepos: [],
        incidentServices: [],
        collaboratorPersonIds: [],
      },
      sections: [
        {
          serviceId: "linear",
          totalItemsInWindow: 3,
          items: [
            {
              itemId: "linear:1",
              title: "low",
              modifiedAt: 0,
              relevanceScore: 0.1,
              relevanceReasons: [],
            },
            {
              itemId: "linear:2",
              title: "high",
              modifiedAt: 0,
              relevanceScore: 0.9,
              relevanceReasons: [],
            },
          ],
        },
      ],
    };
    const md = renderCatchup(brief);
    const linearIdx = md.indexOf("## linear");
    const highIdx = md.indexOf("**high**");
    const lowIdx = md.indexOf("**low**");
    expect(linearIdx).toBeGreaterThan(-1);
    expect(highIdx).toBeGreaterThan(linearIdx);
    expect(lowIdx).toBeGreaterThan(highIdx);
  });
});

const HUDDLE_BASE: Pick<HuddleBrief, BriefMetaKeys> = {
  kind: "huddle",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 1_500,
};

describe("renderHuddle", () => {
  test("full fixture: per-contributor PR/ticket/incident lines, who name", () => {
    const brief: HuddleBrief = {
      ...HUDDLE_BASE,
      gaps: [],
      query: { sinceMs: 24 * 60 * 60 * 1000 },
      contributions: [
        {
          peerId: "peer:aa",
          who: "Alice",
          prs: [{ title: "merge billing", snippet: "", service: "github", modifiedAt: 10 }],
          tickets: [{ title: "BILL-12", snippet: "", service: "jira", modifiedAt: 9 }],
          incidents: [{ title: "latency spike", snippet: "", service: "pagerduty", modifiedAt: 8 }],
        },
      ],
    };
    const md = renderHuddle(brief);
    expect(md).toContain("# Team Huddle");
    expect(md).toContain("## Alice");
    expect(md).toContain("- PR: merge billing");
    expect(md).toContain("- Ticket: BILL-12");
    expect(md).toContain("- Incident: latency spike");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 1.5 s_");
  });

  test("contributor with no items renders _quiet_; null who falls back to peerId", () => {
    const brief: HuddleBrief = {
      ...HUDDLE_BASE,
      gaps: [],
      query: { sinceMs: 1_000 },
      contributions: [{ peerId: "peer:zz", who: null, prs: [], tickets: [], incidents: [] }],
    };
    const md = renderHuddle(brief);
    expect(md).toContain("## peer:zz");
    expect(md).toContain("_quiet_");
  });

  test("no contributions yields the empty-state line", () => {
    const brief: HuddleBrief = {
      ...HUDDLE_BASE,
      gaps: [],
      query: { sinceMs: 1_000 },
      contributions: [],
    };
    expect(renderHuddle(brief)).toContain("_no teammate activity in the window_");
  });
});

const JANITOR_BASE: Pick<JanitorBrief, BriefMetaKeys> = {
  kind: "janitor",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 700,
};

describe("renderJanitor", () => {
  test("idle with a named cleanup action renders the runnable command", () => {
    const brief: JanitorBrief = {
      ...JANITOR_BASE,
      gaps: [],
      query: { resourceRef: "i-12345", idleDays: 14 },
      idle: true,
      proposalSuppressed: false,
      cleanupAction: "cloud.instance.terminate",
      peersClear: 3,
      peersTouched: [],
    };
    const md = renderJanitor(brief);
    expect(md).toContain("# Janitor: i-12345");
    expect(md).toContain("Idle ≥ 14d across 3 peer(s).");
    expect(md).toContain("`nimbus run cloud.instance.terminate i-12345`");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 0.7 s_");
  });

  test("idle with no cleanup action renders the bare 'Consider cleanup' verdict", () => {
    const brief: JanitorBrief = {
      ...JANITOR_BASE,
      gaps: [],
      query: { resourceRef: "i-99", idleDays: 30 },
      idle: true,
      proposalSuppressed: false,
      cleanupAction: null,
      peersClear: 1,
      peersTouched: [],
    };
    const md = renderJanitor(brief);
    expect(md).toContain("Idle ≥ 30d across 1 peer(s). Consider cleanup.");
    expect(md).not.toContain("nimbus run");
  });

  test("proposalSuppressed wins over idle and shows the withheld verdict", () => {
    const brief: JanitorBrief = {
      ...JANITOR_BASE,
      gaps: [{ category: "missing_connector", detail: "no paired peers — run `nimbus team pair`" }],
      query: { resourceRef: "i-12345", idleDays: 14 },
      idle: false,
      proposalSuppressed: true,
      cleanupAction: null,
      peersClear: 0,
      peersTouched: [],
    };
    const md = renderJanitor(brief);
    expect(md).toContain("proposal withheld");
    expect(md).toContain("## Gaps");
    expect(md).toContain("no paired peers");
  });

  test("not idle lists touched peers; null who falls back to peerId, null recency to '?'", () => {
    const brief: JanitorBrief = {
      ...JANITOR_BASE,
      gaps: [],
      query: { resourceRef: "i-12345", idleDays: 14 },
      idle: false,
      proposalSuppressed: false,
      cleanupAction: null,
      peersClear: 0,
      peersTouched: [
        { peerId: "peer:aa", who: "Alice", lastSeenDaysAgo: 2 },
        { peerId: "peer:zz", who: null, lastSeenDaysAgo: null },
      ],
    };
    const md = renderJanitor(brief);
    expect(md).toContain("Still in use:");
    expect(md).toContain("Alice: last seen 2d ago");
    expect(md).toContain("peer:zz: last seen ?d ago");
  });
});

const PREFLIGHT_BASE: Pick<PreflightBrief, BriefMetaKeys> = {
  kind: "preflight",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 3_200,
};

describe("renderPreflight", () => {
  test("renders one line per downstream covering every status icon; null who → peerId", () => {
    const brief: PreflightBrief = {
      ...PREFLIGHT_BASE,
      gaps: [],
      query: { ref: "HEAD~1..HEAD", namespace: "project:zurich" },
      downstreams: [
        { peerId: "peer:aa", who: "Alice", status: "pass", summary: "42 passed" },
        { peerId: "peer:bb", who: "Bob", status: "fail", summary: "3 failed" },
        { peerId: "peer:cc", who: "Cara", status: "declined", summary: "owner declined" },
        { peerId: "peer:dd", who: null, status: "not_configured", summary: "no command" },
      ],
      anyFailed: true,
      anyIncomplete: true,
    };
    const md = renderPreflight(brief);
    expect(md).toContain("# Preflight: HEAD~1..HEAD");
    expect(md).toContain("**Alice**: ✅ pass — 42 passed");
    expect(md).toContain("**Bob**: ❌ fail — 3 failed");
    expect(md).toContain("**Cara**: ⏸ declined — owner declined");
    expect(md).toContain("**peer:dd**: ⚠ not configured — no command");
    expect(md).not.toContain("## Gaps");
    expect(md).toContain("_generated in 3.2 s_");
  });

  test("no reachable downstreams yields the empty-state line and renders gaps", () => {
    const brief: PreflightBrief = {
      ...PREFLIGHT_BASE,
      gaps: [{ category: "missing_connector", detail: "no paired peers — run `nimbus team pair`" }],
      query: { ref: "HEAD", namespace: "n" },
      downstreams: [],
      anyFailed: false,
      anyIncomplete: true,
    };
    const md = renderPreflight(brief);
    expect(md).toContain("_no downstream owners reachable_");
    expect(md).toContain("## Gaps");
    expect(md).toContain("no paired peers");
  });
});
