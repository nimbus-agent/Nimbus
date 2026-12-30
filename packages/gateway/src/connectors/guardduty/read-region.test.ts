import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";
import type { SyncContext } from "../../sync/types.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import { guarddutyClient } from "./guardduty-client.ts";
import { type RegionTurn, readRegion } from "./read-region.ts";
import { type RegionMemory, unreadRegion } from "./region-state.ts";
import { FakeGuardduty } from "./testing/fake-guardduty.ts";
import { DETECTOR, finding, findingId } from "./testing/findings.ts";

const START = Date.parse("2026-12-30T09:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REGION = "eu-west-1";
const OTHER = "00aa11bb";

let db: Database;
let ctx: SyncContext;
let aws: FakeGuardduty;
let now: number;
let memory: RegionMemory;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "guardduty");
  aws = new FakeGuardduty();
  now = START;
  memory = unreadRegion(REGION);
});
afterEach(() => db.close());

const at = (ms: number) => new Date(ms).toISOString();

/** One turn, five minutes after the last one. */
async function turn(): Promise<RegionTurn> {
  now += 5 * MINUTE;
  aws.commands.length = 0;
  const done = await readRegion(
    { ctx, client: guarddutyClient(aws.run), nowMs: now, now: () => now },
    memory,
  );
  memory = done.after;
  return done;
}

const threat = (n: number) => ctx.storedThreat(findingId(n));
const state = (n: number) => threat(n)?.state;
const count = (where = "1") =>
  (db.query(`SELECT COUNT(*) AS n FROM item WHERE ${where}`).get() as { n: number }).n;
const openCount = () => ctx.storedOpenThreats(DETECTOR, null, 5000).length;
/** `n` findings from number `from` on. */
const many = (n: number, from: number, over: Parameters<typeof finding>[0] = {}) =>
  Array.from({ length: n }, (_, i) => finding({ id: findingId(from + i), ...over }));
const failing = (command: string, from = 1) => {
  let seen = 0;
  aws.instead = (args) => {
    if (args[1] !== command) return undefined;
    seen += 1;
    return seen >= from ? { ok: false, text: "", stderr: "timed out" } : undefined;
  };
};
const healthy = () => {
  aws.instead = () => undefined;
};
const wasWhole = () =>
  aws.asked("list-findings").some((c) => c.join(" ").includes('"SortCriteria"'));

describe("the first read", () => {
  test("stores what is open and leaves out what is archived already", async () => {
    aws.put(REGION, finding({ id: findingId(1) }), finding({ id: findingId(2), archived: true }));
    const done = await turn();
    expect(done).toMatchObject({ stored: 1, unreadable: 0, error: null });
    expect(memory).toEqual({
      region: REGION,
      state: "read",
      detectorId: DETECTOR,
      detectorMs: now,
      completeMs: now,
      wholeMs: now,
      attemptMs: now,
      afterId: null,
      name: REGION,
    });
    expect(count()).toBe(1);
  });

  test("1,000 are read whole, one more is a cut, and the worst come first", async () => {
    aws.put(REGION, ...many(1000, 1, { severity: 2 }));
    await turn();
    expect(memory.state).toBe("read");
    expect(count()).toBe(1000);

    memory = unreadRegion(REGION);
    db.run("DELETE FROM item");
    aws.put(REGION, finding({ id: findingId(5000), severity: 9 }));
    await turn();
    expect(memory.state).toBe("cut");
    expect(count()).toBe(1000);
    expect(state(5000)).toBe("open");
  });

  test("samples and findings that cannot be read do not count towards the 1,000", async () => {
    aws.put(REGION, ...many(900, 1, { sample: true, severity: 9 }), ...many(5, 1000));
    aws.put(REGION, finding({ id: findingId(2000), top: { Type: null } }));
    expect(await turn()).toMatchObject({ stored: 5, unreadable: 1 });
    expect(count()).toBe(5);
  });

  test("more than 3,000 listed is a cut even when few of them are stored", async () => {
    aws.put(REGION, ...many(3001, 1, { sample: true }));
    await turn();
    expect(memory.state).toBe("cut");
    expect(aws.asked("get-findings")).toHaveLength(60);
  });
});

describe("a finding that cannot be read", () => {
  const broken = (updatedAt: string) =>
    finding({ id: findingId(7), top: { Severity: "8" }, updatedAt });

  test("in the first read: the Region does not count as read until a whole read finds none", async () => {
    aws.put(REGION, broken(at(START)));
    await turn();
    expect(memory.state).toBe("unreadable");
    await turn();
    expect(wasWhole()).toBe(false);
    expect(memory.state).toBe("unreadable");
    aws.region(REGION).findings.clear();
    now += DAY;
    await turn();
    expect(memory.state).toBe("read");
  });

  test("among the changes", async () => {
    await turn();
    expect(memory.state).toBe("read");
    aws.put(REGION, broken(at(now + MINUTE)));
    await turn();
    expect(memory.state).toBe("unreadable");
  });
});

describe("what changed", () => {
  beforeEach(async () => {
    aws.put(REGION, ...many(3, 1, { updatedAt: at(START - DAY) }));
    await turn();
  });

  test("a new threat and an archived one, with one short list", async () => {
    aws.put(REGION, finding({ id: findingId(9), updatedAt: at(now + MINUTE) }));
    aws.archive(REGION, findingId(1), at(now + MINUTE));
    await turn();
    expect(wasWhole()).toBe(false);
    expect([1, 2, 9].map(state)).toEqual(["archived", "open", "open"]);
    expect(threat(1)?.closedAtMs).toBe(now);
    expect(memory).toMatchObject({ state: "read", completeMs: now, wholeMs: START + 5 * MINUTE });
  });

  test("an archived one read again in the overlap keeps its first closing time", async () => {
    aws.archive(REGION, findingId(1), at(now + MINUTE));
    await turn();
    const closedAtMs = now;
    await turn();
    expect(aws.asked("get-findings")).toHaveLength(1);
    expect(threat(1)?.closedAtMs).toBe(closedAtMs);
  });

  test("opened again it has no closing time", async () => {
    aws.archive(REGION, findingId(1), at(now + MINUTE));
    await turn();
    aws.archive(REGION, findingId(1), at(now + MINUTE), false);
    await turn();
    expect(threat(1)).toMatchObject({ state: "open", closedAtMs: null });
  });

  test("one that was archived before Nimbus ever saw it is not stored", async () => {
    aws.put(REGION, finding({ id: findingId(9), archived: true, updatedAt: at(now + MINUTE) }));
    await turn();
    expect(threat(9)).toBeNull();
  });

  test.each<[string, Parameters<typeof finding>[0]]>([
    ["samples", { sample: true }],
    ["findings with the same time", {}],
  ])("a list cut by 1,000 %s is followed by a whole read", async (_name, over) => {
    const before = memory;
    aws.put(REGION, ...many(1001, 100, { ...over, updatedAt: at(now + MINUTE) }));
    aws.put(REGION, finding({ id: findingId(9), severity: 9, updatedAt: at(now + MINUTE) }));
    await turn();
    expect(memory).toMatchObject({
      state: "cut",
      completeMs: before.completeMs,
      wholeMs: null,
    });
    await turn();
    expect(wasWhole()).toBe(true);
    expect([1, 2, 3, 9].map(state)).toContain("open");
    expect(state(9)).toBe("open");
    expect(memory).toMatchObject({ completeMs: now, wholeMs: now });
  });
});

test("once a day everything open is read, so what no list of changes showed is found", async () => {
  aws.put(REGION, finding({ id: findingId(1) }));
  await turn();
  aws.archive(REGION, findingId(1), at(now + MINUTE));
  await turn();
  expect(state(1)).toBe("archived");
  aws.archive(REGION, findingId(1), at(START - DAY), false);
  aws.put(REGION, finding({ id: findingId(2), updatedAt: at(START - DAY) }));
  await turn();
  expect([1, 2].map(state)).toEqual(["archived", undefined]);
  now += DAY;
  await turn();
  expect(wasWhole()).toBe(true);
  expect([1, 2].map(state)).toEqual(["open", "open"]);
});

describe("a Region that was cut", () => {
  beforeEach(async () => {
    aws.put(REGION, ...many(1001, 1, { updatedAt: at(START - DAY) }));
    await turn();
    expect(memory.state).toBe("cut");
    aws.region(REGION).findings.clear();
    aws.put(REGION, ...many(2, 1, { updatedAt: at(START - DAY) }));
  });

  test("stays cut through changes, and a day later a whole read clears it", async () => {
    await turn();
    expect(wasWhole()).toBe(false);
    expect(memory.state).toBe("cut");
    now += DAY;
    await turn();
    expect(wasWhole()).toBe(true);
    expect(memory.state).toBe("read");
  });

  test.each([
    ["the change list", "list-findings", 0],
    ["the detector", "list-detectors", 60 * MINUTE],
  ] as const)(
    "a failure of %s does not make it read: a whole read must come first",
    async (_name, command, later) => {
      now += later;
      failing(command);
      expect((await turn()).error?.message).toContain("the aws command failed");
      expect(memory).toMatchObject({ state: "failed", detectorId: DETECTOR, wholeMs: null });
      expect(memory.completeMs).not.toBeNull();
      healthy();
      aws.put(REGION, ...many(1001, 1, { updatedAt: at(START - DAY) }));
      await turn();
      expect(wasWhole()).toBe(true);
      expect(memory.state).toBe("cut");
    },
  );
});

test("a whole read that breaks off is begun again, and closes nothing", async () => {
  aws.put(REGION, ...many(120, 1));
  await turn();
  memory = { ...memory, wholeMs: null };
  const { completeMs } = memory;
  failing("get-findings", 2);
  const done = await turn();
  expect(done.stored).toBe(50);
  expect(memory).toMatchObject({ state: "failed", completeMs, wholeMs: null });
  expect(openCount()).toBe(120);
  healthy();
  await turn();
  expect(wasWhole()).toBe(true);
  expect(memory.state).toBe("read");
  expect(openCount()).toBe(120);
});

describe("still open?", () => {
  beforeEach(async () => {
    aws.put(REGION, ...many(3, 1, { updatedAt: at(START - DAY) }));
    await turn();
  });

  test("archived without a new time of change is noticed", async () => {
    aws.archive(REGION, findingId(2), null);
    await turn();
    expect([1, 2, 3].map(state)).toEqual(["open", "archived", "open"]);
    expect(threat(2)?.closedAtMs).toBe(now);
  });

  test("one GuardDuty has deleted is gone, and keeps the rest of what is known", async () => {
    const before = threat(2);
    aws.region(REGION).findings.delete(findingId(2));
    await turn();
    expect(threat(2)).toMatchObject({ state: "gone", closedAtMs: now });
    expect(threat(2)?.row).toEqual({
      ...before?.row,
      syncedAt: now,
      metadata: { ...before?.row.metadata, state: "gone", closed_at_ms: now },
    } as never);
  });

  const asksById = (args: readonly string[]) => args.join(" ").includes('"id"');
  test.each<[string, { ok: boolean; text: string }]>([
    ["cut", { ok: true, text: '{"FindingIds": [], "NextToken": "x"}' }],
    ["damaged", { ok: true, text: '{"FindingIds": [' }],
    ["refused", { ok: false, text: "" }],
  ])("a list that is %s closes nothing and is asked for again", async (_name, answer) => {
    aws.region(REGION).findings.delete(findingId(2));
    aws.instead = (args) => (asksById(args) ? answer : undefined);
    expect((await turn()).error).toBeNull();
    expect(memory.state).toBe("read");
    expect(state(2)).toBe("open");
    healthy();
    await turn();
    expect(state(2)).toBe("gone");
  });

  test("the second question's answer may be cut too", async () => {
    aws.region(REGION).findings.delete(findingId(2));
    aws.instead = (args) =>
      asksById(args) && !args.join(" ").includes("archived")
        ? { ok: true, text: '{"FindingIds": [], "NextToken": "x"}' }
        : undefined;
    await turn();
    expect(state(2)).toBe("open");
  });

  test("more than 100 are asked for in turn", async () => {
    aws.put(REGION, ...many(250, 1, { updatedAt: at(START - DAY) }));
    memory = { ...memory, wholeMs: null };
    await turn();
    for (const id of [...aws.region(REGION).findings.keys()]) aws.archive(REGION, id, null);
    const open: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      await turn();
      open.push(openCount());
    }
    expect(open.at(-1)).toBe(0);
    expect(open[0]).toBeGreaterThan(0);
  });
});

describe("the detector", () => {
  test("is asked for once an hour", async () => {
    await turn();
    await turn();
    expect(aws.asked("list-detectors")).toHaveLength(0);
    now += 60 * MINUTE;
    await turn();
    expect(aws.asked("list-detectors")).toHaveLength(1);
  });

  test("no detector is a state of its own, and is asked for at every turn", async () => {
    aws.region(REGION).detector = null;
    expect((await turn()).error).toBeNull();
    expect(memory).toEqual({
      ...unreadRegion(REGION),
      state: "no_detector",
      detectorMs: now,
      attemptMs: now,
    });
    aws.region(REGION).detector = DETECTOR;
    aws.put(REGION, finding());
    await turn();
    expect(memory.state).toBe("read");
    expect(state(1)).toBe("open");
  });

  test("replaced within the hour: the failure asks for it again, and the Region starts afresh", async () => {
    aws.put(REGION, finding());
    await turn();
    aws.region(REGION).detector = OTHER;
    aws.region(REGION).findings.clear();
    aws.put(REGION, finding({ id: findingId(7), updatedAt: at(START - DAY) }));
    await turn();
    expect(memory).toMatchObject({ state: "failed", detectorId: DETECTOR });
    await turn();
    expect(memory).toMatchObject({ state: "read", detectorId: OTHER, completeMs: now });
    expect(state(7)).toBe("open");
    // The old detector's threats are not this turn's business: the connector closes them.
    expect(state(1)).toBe("open");
  });
});

test("a Region that may not be read keeps what is known", async () => {
  aws.put(REGION, finding());
  await turn();
  const { completeMs } = memory;
  aws.region(REGION).refuse = "AccessDeniedException";
  const done = await turn();
  expect(done.error?.message).toContain("AWS error AccessDeniedException");
  expect(memory).toMatchObject({ state: "not_allowed", detectorId: DETECTOR, completeMs });
  expect(state(1)).toBe("open");
});

test("anything but a refusal by AWS ends the turn, and is not remembered as one", async () => {
  aws.instead = () => {
    throw new Error("stopped");
  };
  await expect(turn()).rejects.toThrow("stopped");
});
