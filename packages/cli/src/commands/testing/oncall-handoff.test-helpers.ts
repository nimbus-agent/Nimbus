export const NOW = Date.UTC(2026, 10, 16, 18, 0);
export const H = 3_600_000;

export function result(over: Record<string, unknown> = {}) {
  return {
    status: "ok",
    asOfMs: NOW,
    window: {
      fromMs: NOW - 5 * H,
      toMs: NOW,
      basis: "own_shift",
      reason:
        "Your current on-call shift began 2026-11-16 13:00 UTC; the window runs from there to now.",
    },
    service: null,
    known: [],
    shift: {
      status: "ok",
      mine: [
        {
          source: "pagerduty",
          userName: "Alice Ng",
          scheduleName: "Payments primary",
          policyName: null,
          level: 1,
          startMs: NOW - 5 * H,
          endMs: NOW + 3 * H,
          isMe: true,
        },
      ],
      onCallNow: [
        {
          source: "pagerduty",
          userName: "Alice Ng",
          scheduleName: "Payments primary",
          policyName: "Payments policy",
          level: 1,
          startMs: null,
          endMs: null,
          isMe: true,
        },
      ],
      next: [
        {
          source: "jsm",
          userName: "Bob\u001b[31m Roy",
          scheduleName: null,
          policyName: null,
          level: null,
          startMs: null,
          endMs: null,
          isMe: false,
        },
      ],
      sources: [
        { source: "pagerduty", oldestFetchedMs: NOW - 3 * 60_000, stale: false },
        { source: "jsm", oldestFetchedMs: null, stale: true },
      ],
    },
    events: {
      items: [
        {
          kind: "opened",
          source: "pagerduty",
          itemId: "pagerduty:A",
          title: "Checkout 500s",
          url: null,
          atMs: NOW - 3 * H,
          atBasis: "provider",
          key: null,
          from: null,
          to: null,
        },
        {
          kind: "state_changed",
          source: "pagerduty",
          itemId: "pagerduty:A",
          title: "Checkout 500s",
          url: null,
          atMs: NOW - 2 * H,
          atBasis: "observed",
          key: "status",
          from: "triggered",
          to: "acknowledged",
        },
        {
          kind: "resolved",
          source: "jsm",
          itemId: "jira:AL1",
          title: "Alert",
          url: null,
          atMs: NOW - H,
          atBasis: "provider",
          key: "status",
          from: null,
          to: null,
        },
      ],
      total: 4,
    },
    deployments: {
      items: [
        {
          id: "d1",
          title: "Deploy d1",
          serviceId: "checkout",
          environment: "prod",
          conclusion: "success",
          startedAtMs: NOW - 3 * H,
        },
      ],
      total: 1,
    },
    stillOpen: {
      items: [
        {
          source: "pagerduty",
          itemId: "pagerduty:B",
          title: "Slow search",
          status: "triggered",
          severity: "P2",
          openedAtMs: NOW - 9 * H,
          acknowledged: null,
        },
        {
          source: "jsm",
          itemId: "jira:AL2",
          title: "Disk",
          status: "open",
          severity: null,
          openedAtMs: null,
          acknowledged: true,
        },
      ],
      total: 2,
    },
    watch: {
      flagged: {
        items: [
          {
            reason: "reopened",
            source: "pagerduty",
            itemId: "pagerduty:RE",
            title: "Again",
            detail: "status went resolved -> triggered",
          },
          {
            reason: "changed_state_repeatedly",
            source: "pagerduty",
            itemId: "pagerduty:A",
            title: "Checkout 500s",
            detail: "status changed 2 times",
          },
        ],
        total: 2,
      },
      deploysWithIncidents: {
        items: [
          {
            deployment: {
              id: "d1",
              title: "Deploy d1",
              serviceId: "checkout",
              environment: "prod",
              conclusion: "success",
              startedAtMs: NOW - 3 * H,
            },
            items: [
              {
                source: "pagerduty",
                itemId: "pagerduty:A",
                title: "Checkout 500s",
                openedAtMs: NOW - 3 * H + 60_000,
                stillOpen: false,
              },
            ],
          },
        ],
        total: 1,
      },
      due: {
        items: [
          { service: "jira", itemId: "jira:T-1", title: "T1", dueMs: NOW + H, overdue: false },
          { service: "github", itemId: "github:9", title: "T9", dueMs: NOW - H, overdue: true },
        ],
        total: 2,
      },
    },
    freshness: [
      { source: "pagerduty", lastSyncMs: NOW - 120_000 },
      { source: "jira", lastSyncMs: null },
    ],
    historyStartsMs: NOW - 3 * H,
    gaps: [{ code: "observation_time", detail: "Observed times can be late." }],
    ...over,
  };
}
