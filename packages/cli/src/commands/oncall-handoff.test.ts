import { describe, expect, test } from "bun:test";
import { parseOncallHandoffArgs, renderHandoff, toTimeParam } from "./oncall-handoff.ts";
import { H, NOW, result } from "./testing/oncall-handoff.test-helpers.ts";

describe("parseOncallHandoffArgs", () => {
  test("accepts the flags in both spellings and turns a duration into a past time", () => {
    expect(parseOncallHandoffArgs([])).toEqual({ json: false });
    expect(
      parseOncallHandoffArgs(["--since", "12h", "--until=-1h", "--service", "checkout", "--json"]),
    ).toEqual({ json: true, since: "-12h", until: "-1h", service: "checkout" });
    expect(parseOncallHandoffArgs(["--since=2026-11-16T08:00Z"])?.since).toBe("2026-11-16T08:00Z");
    expect(toTimeParam("2D")).toBe("-2d");
    expect(toTimeParam("yesterday-18:00")).toBe("yesterday-18:00");
  });

  test("rejects unknown flags, repeats, missing values and a flag as a service name", () => {
    for (const bad of [
      ["--bogus"],
      ["now"],
      ["--since"],
      ["--since", ""],
      ["--since=12h", "--since", "1h"],
      ["--service", "--json"],
      ["--service="],
    ]) {
      expect(parseOncallHandoffArgs(bad)).toBeUndefined();
    }
  });
});

function ref(over: Record<string, unknown> = {}) {
  return {
    recordId: "inc_0123456789abcdef",
    triggerItemId: "pagerduty:A",
    triggerService: "pagerduty",
    service: "checkout",
    title: "Checkout 500s",
    severity: "p1",
    status: "open",
    openedAtMs: NOW - 3 * H,
    closedAtMs: null,
    ...over,
  };
}

function records(over: Record<string, unknown> = {}) {
  return {
    status: "ok",
    opened: { items: [ref()], total: 1 },
    resolved: {
      items: [ref({ recordId: "inc_r", status: "closed", closedAtMs: NOW - H })],
      total: 1,
    },
    stillOpen: { items: [ref()], total: 3 },
    smouldering: { items: [ref({ reason: "retriggered" })], total: 1 },
    freshness: [
      { service: "pagerduty", connected: true, lastSyncMs: NOW },
      { service: "sentry", connected: true, lastSyncMs: NOW - 60_000 },
      { service: "bigeye", connected: false, lastSyncMs: null },
    ],
    gaps: [{ code: "proposals_runbook_findings", detail: "Proposals are not read." }],
    ...over,
  };
}

describe("renderHandoff incident records (IC9a)", () => {
  test("an absent records key leaves the output unchanged", () => {
    const text = renderHandoff(result() as never);
    expect(text).not.toContain("## Incident records");
    expect(text).toBe(renderHandoff(result({ records: undefined }) as never));
  });

  test("renders the four lists between Still open and Watch-list, its gaps and freshness", () => {
    const text = renderHandoff(result({ records: records() }) as never);
    const order = [
      "## Still open",
      "## Incident records",
      "## Watch-list",
      "## Gaps",
      "## Data freshness",
    ].map((h) => text.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain("Opened in the window:");
    expect(text).toContain("Resolved in the window:");
    expect(text).toContain("Smouldering (open over 4 hours, or re-triggered):");
    expect(text).toContain("(p1, open, re-triggered)");
    expect(text).toContain("... and 2 more (total 3)");
    expect(text).toContain("- Proposals are not read.");
    expect(text).toContain("Sentry last synced:");
    expect(text).toContain("Bigeye last synced: not connected");
  });

  test("no records assembled says so and points at the gaps", () => {
    const text = renderHandoff(
      result({
        records: records({
          status: "no_records",
          opened: { items: [], total: 0 },
          resolved: { items: [], total: 0 },
          stillOpen: { items: [], total: 0 },
          smouldering: { items: [], total: 0 },
        }),
      }) as never,
    );
    expect(text).toContain("No incident record has been assembled yet; see Gaps.");
  });

  test("empty lists say none, and control and bidi characters in a record title are stripped", () => {
    const bidi = String.fromCharCode(0x202e);
    const esc = String.fromCharCode(0x1b);
    const bel = String.fromCharCode(7);
    const evil = ref({ title: `Pay${esc}[31mments${bidi}evil`, service: `svc${bel}` });
    const text = renderHandoff(
      result({
        records: records({
          opened: { items: [evil], total: 1 },
          resolved: { items: [], total: 0 },
        }),
      }) as never,
    );
    expect(text).toContain("Resolved in the window:\n- none\n");
    expect(text).not.toContain(esc);
    expect(text).not.toContain(bel);
    expect(text).not.toContain(bidi);
  });
});

describe("renderHandoff", () => {
  test("renders every section, the window reason, and the reserved sections last", () => {
    const text = renderHandoff(result() as never);
    const order = [
      "# On-call handoff",
      "## Shift",
      "## Events during the shift",
      "## Still open",
      "## Watch-list",
      "## Gaps",
      "## Data freshness",
    ].map((h) => text.indexOf(h));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain("Your current on-call shift began");
    expect(text).toContain("Your shift:");
    expect(text).toContain("<- you");
    expect(text).toContain("Next on call:");
    expect(text).toContain("changed status: triggered -> acknowledged");
    expect(text).toContain("(observed)");
    expect(text).toContain("resolved status: Alert");
    expect(text).toContain("... and 1 more (total 4)");
    expect(text).toContain("Reopened: Again");
    expect(text).toContain("Changed state repeatedly");
    expect(text).toContain("(closed): Checkout 500s");
    expect(text).toContain("OVERDUE");
    expect(text).toContain("opened time unknown");
    expect(text).toContain("acknowledged");
    expect(text).toContain("Jira last synced: never recorded");
    expect(text).toContain("older than 1 h");
    expect(text).toContain("shifts: age unknown");
    expect(text).toContain("State-change history begins");
    // Provider text is stripped of control characters before it reaches a terminal.
    expect(text).not.toContain("\u001b");
  });

  test("empty lists say what they cover, never a bare 'nothing happened'", () => {
    const empty = result({
      shift: { status: "no_data", mine: [], onCallNow: [], next: [], sources: [] },
      events: { items: [], total: 0 },
      deployments: { items: [], total: 0 },
      stillOpen: { items: [], total: 0 },
      watch: {
        flagged: { items: [], total: 0 },
        deploysWithIncidents: { items: [], total: 0 },
        due: { items: [], total: 0 },
      },
      historyStartsMs: null,
      service: "checkout",
    });
    const text = renderHandoff(empty as never);
    expect(text).toContain("# On-call handoff for checkout");
    expect(text).toContain("No on-call shifts are indexed; see Gaps.");
    expect(text).toContain("No incident or alert events are recorded in this window.");
    expect(text).toContain("No open incident or alert is recorded at the end of the window.");
    expect(text).toContain("State-change history: none recorded yet");
    expect(text).toContain("## Gaps");
  });

  test("a shift section with nobody on call says so", () => {
    const text = renderHandoff(
      result({
        shift: { status: "none_on_call", mine: [], onCallNow: [], next: [], sources: [] },
      }) as never,
    );
    expect(text).toContain("No indexed shift covers now.");
  });
});

describe("renderHandoff says what it does not know", () => {
  test("a record source that is connected but never synced is not called disconnected", () => {
    const text = renderHandoff(
      result({
        records: records({
          freshness: [
            { service: "sentry", connected: true, lastSyncMs: null },
            { service: "bigeye", connected: false, lastSyncMs: null },
          ],
        }),
      }) as never,
    );
    expect(text).toContain("- Sentry last synced: never recorded\n");
    expect(text).toContain("- Bigeye last synced: not connected\n");
  });

  test("a record with no open time and an unknown smouldering reason says both, cleaned", () => {
    const odd = ref({ openedAtMs: null, service: null, reason: "new\u001b_reason" });
    const text = renderHandoff(
      result({ records: records({ smouldering: { items: [odd], total: 1 } }) }) as never,
    );
    expect(text).toContain(
      "- PagerDuty: Checkout 500s [inc_0123456789abcdef] opened time unknown (p1, open, new_reason)",
    );
  });
});
