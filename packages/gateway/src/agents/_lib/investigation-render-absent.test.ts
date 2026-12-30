import { describe, expect, test } from "bun:test";
import type { Investigation, SentryIssueRow } from "../../incident/investigate.ts";
import { actions, dataContext, related, sentry, summary } from "./investigation-render.ts";

const INV: Investigation = {
  recordId: "inc_0123456789abcdef",
  version: 2,
  asOfMs: 0,
  span: { fromMs: 0, toMs: 3_600_000 },
  trigger: {
    itemId: "pagerduty:P1",
    service: "pagerduty",
    type: "incident",
    title: "Latency",
    url: null,
    status: "triggered",
    severity: null,
    openedAtMs: null,
    closedAtMs: null,
  },
  binding: { bound: false, service: null, via: null },
  sentry: { status: "not_scoped", projects: [], rows: [], total: 0, scanCapped: false },
  candidates: null,
  data: null,
  relatedOpen: { items: [], total: 0 },
  actions: [],
  leads: [],
  gaps: [],
  freshness: [],
  recordAssembledAtMs: 0,
};

const BARE_ROW: SentryIssueRow = {
  itemId: "sentry:1",
  title: "TypeError",
  url: null,
  project: "web",
  level: null,
  status: null,
  count: null,
  userCount: null,
  firstSeenMs: null,
  lastSeenMs: 0,
  newSinceDeploy: false,
};

describe("an investigation says what a source did not report", () => {
  test("an unbound record with no severity and no opening time", () => {
    const text = summary(INV);
    expect(text).toContain("severity not reported");
    expect(text).toContain("- Opened: not recorded by the source");
    expect(text).toContain("- Service: not bound to a configured service");
  });

  test("a binding with no rule names an unknown rule", () => {
    const text = summary({ ...INV, binding: { bound: true, service: "checkout", via: null } });
    expect(text).toContain("(bound by an unknown rule)");
  });

  test("an issue row carries only the facts it has, then how many are not shown", () => {
    const text = sentry({
      ...INV,
      sentry: { status: "ok", projects: ["web"], rows: [BARE_ROW], total: 3, scanCapped: false },
    });
    expect(text).toContain(": project web; last seen 1970-01-01 00:00 UTC\n");
    expect(text).toEndWith("_and 2 more_");
    expect(text).not.toContain("events");
  });

  test("a data block with no model says none", () => {
    const text = dataContext({
      ...INV,
      data: {
        models: [],
        totals: { lineage: 0, orchestration: 0, prs: 0 },
        lineage: [],
        orchestration: [],
      },
    });
    expect(text).toContain("- Models: none");
  });

  test("another open record with no severity or time, and the number not shown", () => {
    const text = related({
      ...INV,
      relatedOpen: {
        items: [
          { recordId: "inc_b", source: "jsm", severity: null, title: "Disk", openedAtMs: null },
        ],
        total: 2,
      },
    });
    expect(text).toContain("jsm opened at an unknown time: Disk");
    expect(text).toEndWith("_and 1 more_");
  });

  test("a linked action of a kind with no word of its own is recorded", () => {
    const action = { atMs: 0, kind: "action_other", text: "rollback" };
    const text = actions({ ...INV, actions: [action as Investigation["actions"][number]] });
    expect(text).toContain("recorded: rollback");
  });
});
