import { describe, expect, test } from "bun:test";
import { selectLastDeploymentBefore, selectServiceMessages } from "./oncall-queries.ts";
import {
  DAY,
  db,
  HOUR,
  insertDeployment,
  insertItem,
  NOW,
} from "./testing/oncall-queries.test-helpers.ts";

describe("selectLastDeploymentBefore", () => {
  test("picks the newest deploy that started STRICTLY before the incident opened", () => {
    const d = db();
    insertDeployment(d, { id: "dep-old", startedAtMs: NOW - 5 * HOUR });
    insertDeployment(d, { id: "dep-near", startedAtMs: NOW - 3 * HOUR });
    insertDeployment(d, { id: "dep-after", startedAtMs: NOW - 1 * HOUR });
    const got = selectLastDeploymentBefore(d, "checkout", ["prod"], NOW - 2 * HOUR);
    expect(got?.id).toBe("dep-near");
  });

  test("a deploy that started at the exact open instant does not count as BEFORE", () => {
    const d = db();
    insertDeployment(d, { id: "dep-exact", startedAtMs: NOW - 2 * HOUR });
    expect(selectLastDeploymentBefore(d, "checkout", ["prod"], NOW - 2 * HOUR)).toBeNull();
  });

  test("scopes to the service and the configured environments", () => {
    const d = db();
    insertDeployment(d, { id: "dep-other-svc", serviceId: "billing", startedAtMs: NOW - 3 * HOUR });
    insertDeployment(d, { id: "dep-staging", environment: "staging", startedAtMs: NOW - 3 * HOUR });
    expect(selectLastDeploymentBefore(d, "checkout", ["prod"], NOW)).toBeNull();
  });

  test("returns null when nothing precedes the incident", () => {
    expect(selectLastDeploymentBefore(db(), "checkout", ["prod"], NOW)).toBeNull();
  });
});

describe("selectServiceMessages", () => {
  test("matches chat messages naming the service inside the window", () => {
    const d = db();
    insertItem(d, {
      id: "msg-1",
      type: "message",
      service: "slack",
      title: "checkout is throwing 500s",
      body: "checkout is throwing 500s",
      modifiedAt: NOW - HOUR,
    });
    insertItem(d, {
      id: "msg-2",
      type: "message",
      service: "slack",
      title: "lunch?",
      body: "lunch?",
      modifiedAt: NOW - HOUR,
    });
    const got = selectServiceMessages(d, { fromMs: NOW - DAY, toMs: NOW }, "checkout");
    expect(got.map((m) => m.id)).toEqual(["msg-1"]);
  });

  test("excludes messages outside the window", () => {
    const d = db();
    insertItem(d, {
      id: "msg-old",
      type: "message",
      service: "slack",
      title: "checkout was down",
      body: "checkout was down",
      modifiedAt: NOW - 3 * DAY,
    });
    expect(selectServiceMessages(d, { fromMs: NOW - DAY, toMs: NOW }, "checkout")).toEqual([]);
  });

  test("a service name with FTS syntax in it does not blow up the query", () => {
    const d = db();
    insertItem(d, { id: "msg-1", type: "message", service: "slack", title: "hi", body: "hi" });
    expect(() =>
      selectServiceMessages(d, { fromMs: NOW - DAY, toMs: NOW }, 'checkout OR "x'),
    ).not.toThrow();
  });

  test("an empty service name matches nothing rather than everything", () => {
    const d = db();
    insertItem(d, { id: "msg-1", type: "message", service: "slack", title: "hi", body: "hi" });
    expect(selectServiceMessages(d, { fromMs: NOW - DAY, toMs: NOW }, "")).toEqual([]);
  });
});
