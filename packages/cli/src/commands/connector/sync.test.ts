import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../../test/helpers/cli-mocks.ts";
import { runConnector, setupConnectorTests } from "../testing/connector.test-helpers.ts";
import { type WatchDeps, watchSync } from "./sync.ts";
import type { SyncProgress } from "./sync-progress.ts";

const T0 = 1_000_000;
const OK = { serviceId: "jira", status: "ok", healthState: "healthy", lastError: null };
const at = (progress: SyncProgress): object => ({ ...OK, progress });

type Answer = object | Error | Promise<unknown>;

/** Answers `connector.status` with `statuses` in order (the last one repeats) and records the line. */
function watched(statuses: Answer[], syncReply: Answer = { ok: true, accepted: true }) {
  let now = T0;
  let looks = 0;
  let interrupt!: () => void;
  const drawn: string[] = [];
  const calls: [string, unknown][] = [];
  const interrupted = new Promise<void>((r) => {
    interrupt = r;
  });
  const deps: WatchDeps = {
    call: async <R>(method: string, params: unknown): Promise<R> => {
      calls.push([method, params]);
      const answer =
        method === "connector.sync" ? syncReply : statuses[Math.min(looks++, statuses.length - 1)];
      if (answer instanceof Error) throw answer;
      return (await answer) as R;
    },
    now: () => now,
    sleep: async (ms) => {
      now += ms;
      await new Promise((r) => setTimeout(r, 0));
    },
    draw: (text) => void drawn.push(text),
    interrupted,
  };
  return { run: () => watchSync(deps, { serviceId: "jira" }), drawn, calls, interrupt };
}

describe("watchSync", () => {
  test("draws each state and ends with the items and the time", async () => {
    const w = watched([
      OK,
      at({ phase: "queued", queuedBehind: 2 }),
      at({ phase: "working", startedAt: T0, itemsSaved: 40, lastActivityAt: T0 }),
      at({ phase: "waiting", startedAt: T0, itemsSaved: 90, waitingUntil: T0 + 42_000 }),
      { ...OK, telemetry: [] },
    ]);
    const result = await w.run();
    expect(result.kind).toBe("done");
    expect(result).toMatchObject({ line: expect.stringMatching(/^Synced: jira {3}90 items/) });
    const text = w.drawn.join("\n");
    expect(text).toContain("queued behind 2 other syncs");
    expect(text).toContain("40 items");
    expect(text).toContain("goes on in 39s");
    expect(w.calls).toContainEqual(["connector.sync", { serviceId: "jira", wait: false }]);
  });

  test("a sync over before the first look takes its items from the run records", async () => {
    const telemetry = [
      { startedAt: T0 + 5, itemsUpserted: 7 },
      { startedAt: T0 - 90_000, itemsUpserted: 500 },
    ];
    const result = await watched([OK, { ...OK, telemetry }]).run();
    expect(result).toMatchObject({
      kind: "done",
      line: expect.stringContaining("Synced: jira   7 items"),
    });
  });

  for (const [healthState, text] of [
    ["rate_limited", "takes no more requests"],
    ["unauthenticated", "Sign in: nimbus connector auth jira"],
    ["not_configured", "Sign in: nimbus connector auth jira"],
    ["error", "Sync HTTP 500"],
  ] as const) {
    test(`a sync that ends as ${healthState} at once is a failure with its reason`, async () => {
      const lastError = healthState === "error" ? "Sync HTTP 500" : null;
      const result = await watched([OK, { ...OK, healthState, lastError }]).run();
      expect(result).toMatchObject({ kind: "failed", line: expect.stringContaining(text) });
    });
  }

  test("a later part that fails is a failure, with what was saved before", async () => {
    const working = at({ phase: "working", startedAt: T0, itemsSaved: 300, lastActivityAt: T0 });
    const failed = { ...OK, status: "backoff", lastError: "Sync HTTP 502" };
    const result = await watched([OK, working, failed]).run();
    expect(result).toMatchObject({
      kind: "failed",
      line: expect.stringMatching(/300 items saved\): Sync HTTP 502$/),
    });
  });

  test("paused during the sync is a failure, paused before it is not", async () => {
    const paused = { ...OK, status: "paused", healthState: "paused" };
    expect((await watched([OK, paused]).run()).kind).toBe("failed");
    expect((await watched([paused, paused]).run()).kind).toBe("done");
  });

  test("a gateway that goes away, or a removed connector, is an error that says so", async () => {
    const run = watched([OK, new Error("Unknown connector: jira")]).run();
    await expect(run).rejects.toThrow(
      "Cannot watch the sync of jira any more: Unknown connector: jira",
    );
  });

  test("an unknown connector is refused before anything is asked for", async () => {
    const w = watched([new Error("Unknown connector: jira")]);
    await expect(w.run()).rejects.toThrow("Unknown connector: jira");
    expect(w.calls.map(([method]) => method)).toEqual(["connector.status"]);
  });

  test("Ctrl+C only stops the watching", async () => {
    const w = watched([OK, at({ phase: "working", startedAt: T0, itemsSaved: 1 })]);
    const run = w.run();
    setTimeout(w.interrupt, 5);
    expect(await run).toEqual({ kind: "left" });
    expect(w.calls.filter(([method]) => method === "connector.sync")).toHaveLength(1);
  });

  test("an older gateway answers late: the time is shown, and nothing after Ctrl+C", async () => {
    let answer!: (v: unknown) => void;
    const late = new Promise<unknown>((r) => {
      answer = r;
    });
    const w = watched([OK], late);
    const run = w.run();
    setTimeout(() => answer({ ok: true }), 20);
    expect(await run).toEqual({ kind: "done", line: "Synced: jira" });
    expect(w.drawn).toContain("jira   syncing   3s");

    const left = watched([OK], new Promise(() => undefined));
    const watching = left.run();
    setTimeout(left.interrupt, 5);
    expect(await watching).toEqual({ kind: "left" });
    const drawn = left.drawn.length;
    await new Promise((r) => setTimeout(r, 10));
    expect(left.drawn.length).toBeLessThanOrEqual(drawn + 1);
  });
});

const { out } = setupConnectorTests();

describe("nimbus connector sync without a terminal", () => {
  beforeEach(() => out.reset());
  afterEach(() => clearFixture());

  function answering(reply: object): [string, unknown][] {
    const calls: [string, unknown][] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string, params: unknown) => {
          calls.push([method, params]);
          return reply;
        },
        connect: () => {},
        disconnect: () => {},
      },
    });
    return calls;
  }

  test("--no-wait returns when the sync is accepted", async () => {
    const calls = answering({ ok: true, accepted: true });
    await runConnector(["sync", "github", "--no-wait"]);
    expect(calls).toEqual([["connector.sync", { serviceId: "github", wait: false }]]);
    expect(out.stdout).toContain("Sync requested: github");
  });

  test("--no-wait on an older gateway, which waited after all, says that it synced", async () => {
    answering({ ok: true });
    await runConnector(["sync", "github", "--no-wait"]);
    expect(out.stdout).toContain("Synced: github");
  });

  test("list shows how far a sync is under the table", async () => {
    const progress = { phase: "queued", queuedBehind: 1 };
    answering([{ ...OK, itemCount: 1, consecutiveFailures: 0, progress }]);
    await runConnector(["list"]);
    expect(out.stdout).toContain("Syncing now:");
    expect(out.stdout).toContain("jira   queued behind 1 other sync");
  });
});
