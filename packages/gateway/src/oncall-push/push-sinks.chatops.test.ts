import { expect, test } from "bun:test";
import { renderPushHeadline, renderPushSummary } from "./push-headline.ts";
import type { PushDelivery } from "./push-runner.ts";
import {
  CHATOPS_NOT_RUNNING_REASON,
  createPushDeliverer,
  NO_NAMESPACE_REASON,
  PUSH_NOTIFY_CAP,
} from "./push-sinks.ts";
import { setupPushSinksTests } from "./testing/push-sinks.test-helpers.ts";

const fixture = setupPushSinksTests();
const { item } = fixture;

const NS = "project:pay";
function chatDeliverer(
  post: ((text: string) => Promise<number>) | undefined,
  over: {
    namespace?: string;
    notifyDelivers?: boolean;
    notify?: () => void;
    warn?: (m: string, f: Record<string, string>) => void;
  } = {},
) {
  return createPushDeliverer({
    store: fixture.store,
    notify: over.notify ?? (() => {}),
    ...(over.notifyDelivers === undefined
      ? {}
      : { notifyDelivers: () => over.notifyDelivers === true }),
    emit: () => {},
    now: () => 7,
    chatops: { namespace: over.namespace ?? NS, post: () => post },
    ...(over.warn === undefined ? {} : { warn: over.warn }),
  });
}

test("chatops: an empty namespace skips every row and never posts", async () => {
  let calls = 0;
  await chatDeliverer(async () => (calls += 1), { namespace: "" })([item("pagerduty:A", "ok", 1)]);
  expect(calls).toBe(0);
  expect(fixture.store.get("pagerduty:A")?.delivery["chatops"]).toEqual({
    outcome: "skipped",
    reason: NO_NAMESPACE_REASON,
    at: 7,
  });
});

test("chatops: an unbound poster skips every row", async () => {
  await chatDeliverer(undefined)([item("pagerduty:A", "ok", 1), item("pagerduty:B", "ok", 2)]);
  for (const id of ["pagerduty:A", "pagerduty:B"]) {
    expect(fixture.store.get(id)?.delivery["chatops"]).toMatchObject({
      outcome: "skipped",
      reason: CHATOPS_NOT_RUNNING_REASON,
    });
  }
});

test("chatops: 0 channels → skipped with the namespace named; N → delivered with the real headline", async () => {
  const a = item("pagerduty:A", "ok", 1);
  await chatDeliverer(async () => 0)([a]);
  expect(fixture.store.get("pagerduty:A")?.delivery["chatops"]).toMatchObject({
    outcome: "skipped",
    reason: `namespace ${NS} has no notify channels`,
  });
  const texts: string[] = [];
  const b = item("pagerduty:B", "ok", 1);
  await chatDeliverer(async (t) => {
    texts.push(t);
    return 2;
  })([b]);
  expect(texts).toEqual([renderPushHeadline(b)]);
  expect(fixture.store.get("pagerduty:B")?.delivery["chatops"]).toEqual({
    outcome: "delivered",
    at: 7,
  });
});

test("chatops: a throwing post is failed, says partial, is warned once, and the toast still runs", async () => {
  const warns: [string, Record<string, string>][] = [];
  const toasts: number[] = [];
  await chatDeliverer(
    async () => {
      throw new Error("boom");
    },
    { notify: () => void toasts.push(1), warn: (m, f) => void warns.push([m, f]) },
  )([item("pagerduty:A", "ok", 1)]);
  expect(fixture.store.get("pagerduty:A")?.delivery["chatops"]).toMatchObject({
    outcome: "failed",
    reason: "boom (delivery may be partial)",
  });
  expect(warns).toEqual([
    [
      "[oncall.push] chatops post failed",
      { incidentId: "pagerduty:A", reason: "boom (delivery may be partial)" },
    ],
  ]);
  expect(toasts).toHaveLength(1);
});

test("chatops: a throwing toast does not stop the chat post", async () => {
  let posted = 0;
  await chatDeliverer(async () => (posted += 1), {
    notify: () => {
      throw new Error("toast down");
    },
  })([item("pagerduty:A", "ok", 1)]);
  expect(posted).toBe(1);
  expect(fixture.store.get("pagerduty:A")?.delivery["toast"]?.outcome).toBe("failed");
});

test("chatops: posts even when notifyDelivers is false", async () => {
  let posted = 0;
  await chatDeliverer(async () => (posted += 1), { notifyDelivers: false })([
    item("pagerduty:A", "ok", 1),
  ]);
  expect(posted).toBe(1);
  expect(fixture.store.get("pagerduty:A")?.delivery["toast"]?.outcome).toBe("skipped");
  expect(fixture.store.get("pagerduty:A")?.delivery["chatops"]?.outcome).toBe("delivered");
});

test(`chatops: past ${PUSH_NOTIFY_CAP}, newest-first headlines then ONE summary; rest coalesced`, async () => {
  const items = [1, 5, 3, 4, 2].map((n) => item(`pagerduty:${n}`, "ok", n));
  const texts: string[] = [];
  await chatDeliverer(async (t) => {
    texts.push(t);
    return 1;
  })(items);
  const byId = (id: string) => items.find((d) => d.row.incidentId === id) as (typeof items)[number];
  expect(texts).toEqual([
    renderPushHeadline(byId("pagerduty:5")),
    renderPushHeadline(byId("pagerduty:4")),
    renderPushHeadline(byId("pagerduty:3")),
    renderPushSummary(items, [byId("pagerduty:2"), byId("pagerduty:1")]),
  ]);
  for (const id of ["pagerduty:2", "pagerduty:1"]) {
    expect(fixture.store.get(id)?.delivery["chatops"]).toEqual({ outcome: "coalesced", at: 7 });
  }
});

// The headline loop is sequential by design (the S9382 suppression on it): the channel shows the
// headlines in the order they are posted, so a slow post must hold back the next one rather than
// let it overtake. The FIRST (newest) post is the slow one, so overlapping posts would interleave.
test("chatops: one post in flight at a time — a slow headline holds back the next, and the summary follows them", async () => {
  const items = [1, 2, 3, 4].map((n) => item(`pagerduty:${n}`, "ok", n));
  const events: string[] = [];
  let n = 0;
  await chatDeliverer(async () => {
    n += 1;
    const i = n;
    events.push(`start ${i}`);
    if (i === 1) await new Promise((r) => setTimeout(r, 5));
    events.push(`end ${i}`);
    return 1;
  })(items);
  expect(events).toEqual([
    "start 1",
    "end 1",
    "start 2",
    "end 2",
    "start 3",
    "end 3",
    "start 4",
    "end 4",
  ]);
});

test("chatops: a summary that reaches 0 channels marks the rest skipped, not coalesced", async () => {
  const items = [1, 2, 3, 4].map((n) => item(`pagerduty:${n}`, "ok", n));
  await chatDeliverer(async () => 0)(items);
  expect(fixture.store.get("pagerduty:1")?.delivery["chatops"]).toMatchObject({
    outcome: "skipped",
    reason: `namespace ${NS} has no notify channels`,
  });
});

test("chatops: a failed summary post marks the rest coalesced with the reason, and warns per row", async () => {
  const items = [1, 2, 3, 4, 5].map((n) => item(`pagerduty:${n}`, "ok", n));
  let n = 0;
  const warns: string[] = [];
  await chatDeliverer(
    async () => {
      n += 1;
      if (n === 4) throw new Error("rate limited");
      return 1;
    },
    { warn: (_m, f) => void warns.push(f["incidentId"] ?? "") },
  )(items);
  for (const id of ["pagerduty:2", "pagerduty:1"]) {
    expect(fixture.store.get(id)?.delivery["chatops"]).toMatchObject({
      outcome: "coalesced",
      reason: "summary post failed: rate limited (delivery may be partial)",
    });
  }
  expect(warns).toEqual(["pagerduty:2", "pagerduty:1"]);
});

test("chatops: the poster is read at delivery time, so a later binding is seen", async () => {
  let bound: ((t: string) => Promise<number>) | undefined;
  const deliver = createPushDeliverer({
    store: fixture.store,
    notify: () => {},
    emit: () => {},
    now: () => 7,
    chatops: { namespace: NS, post: () => bound },
  });
  let posted = 0;
  bound = async () => (posted += 1);
  await deliver([item("pagerduty:A", "ok", 1)]);
  expect(posted).toBe(1);
});

test("chatops: a headline render that throws is a failed row, deliver resolves, and the toast still runs", async () => {
  const bad: PushDelivery = {
    ...item("pagerduty:A", "ok", 1),
    incident: null as unknown as PushDelivery["incident"],
  };
  let posted = 0;
  await chatDeliverer(async () => (posted += 1), {})([bad]);
  expect(posted).toBe(0);
  expect(fixture.store.get("pagerduty:A")?.delivery["chatops"]?.outcome).toBe("failed");
  // The toast sink still ran; it is `failed` because its own bodyFor(d) throws on the nulled incident.
  expect(fixture.store.get("pagerduty:A")?.delivery["toast"]?.outcome).toBe("failed");
  const reason = fixture.store.get("pagerduty:A")?.delivery["chatops"]?.reason ?? "";
  expect(reason.startsWith("could not render: ")).toBe(true);
  expect(reason).not.toContain("(delivery may be partial)");
});

test("chatops: a throwing poster getter skips every row as not running, and the toast still runs", async () => {
  const toasts: number[] = [];
  const deliver = createPushDeliverer({
    store: fixture.store,
    notify: () => void toasts.push(1),
    emit: () => {},
    now: () => 7,
    chatops: {
      namespace: NS,
      post: () => {
        throw new Error("getter down");
      },
    },
  });
  await deliver([item("pagerduty:A", "ok", 1), item("pagerduty:B", "ok", 2)]);
  for (const id of ["pagerduty:A", "pagerduty:B"]) {
    expect(fixture.store.get(id)?.delivery["chatops"]).toMatchObject({
      outcome: "skipped",
      reason: CHATOPS_NOT_RUNNING_REASON,
    });
  }
  expect(toasts).toHaveLength(2);
});
