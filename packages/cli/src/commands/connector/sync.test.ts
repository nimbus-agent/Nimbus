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
  const drawn: string[] = [];
  const calls: [string, unknown][] = [];
  const stop = new AbortController();
  const interrupt = (): void => stop.abort();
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
    interrupted: stop.signal,
  };
  return { run: () => watchSync(deps, { serviceId: "jira" }), drawn, calls, interrupt, deps, stop };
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

  test("a sync that did not read everything says so, and is still done", async () => {
    const result = await watched([OK, { ...OK, stoppedEarly: "azure page cap" }]).run();
    expect(result).toMatchObject({
      kind: "done",
      line: expect.stringMatching(/^Synced: jira .*\nIt did not read everything: azure page cap$/),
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

  test("a long sync leaves no listener per look behind, and Ctrl+C ends the pause at once", async () => {
    const working = at({ phase: "working", startedAt: T0, itemsSaved: 1 });
    const w = watched([...Array.from({ length: 50 }, () => working), OK]);
    const signal = w.stop.signal;
    let open = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...a: Parameters<typeof add>) => {
      open += 1;
      add(...a);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
      open -= 1;
      remove(...a);
    }) as typeof signal.removeEventListener;
    expect((await w.run()).kind).toBe("done");
    expect(open).toBe(0);

    const left = watched([OK, working]);
    const pauses: AbortSignal[] = [];
    const deps: WatchDeps = {
      ...left.deps,
      sleep: (_ms, stop) => {
        pauses.push(stop);
        return new Promise((r) => stop.addEventListener("abort", () => r(), { once: true }));
      },
    };
    setTimeout(left.interrupt, 5);
    expect(await watchSync(deps, { serviceId: "jira" })).toEqual({ kind: "left" });
    // The pause of the line drawn while the gateway had not answered ended with its answer.
    expect(pauses.every((stop) => stop.aborted)).toBe(true);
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
    expect(out.stdout).not.toContain("did not read everything");
  });

  test("list names a connector whose last sync did not read everything", async () => {
    answering([{ ...OK, itemCount: 1, consecutiveFailures: 0, stoppedEarly: "alert cap" }]);
    await runConnector(["list"]);
    expect(out.stdout).toContain("The last sync did not read everything:\n  jira   alert cap");
  });
});

/** Back to the start of the line, and the line emptied. */
const CLEAR = "\r\u001b[2K";

describe("nimbus connector sync on a terminal", () => {
  const streams = [process.stdin, process.stdout];
  const before = streams.map((s) => Object.getOwnPropertyDescriptor(s, "isTTY"));
  const exitCode = process.exitCode;
  const write = process.stdout.write;
  /** What went to the terminal beside `console.log`: the live line. */
  let drawn: string[] = [];

  beforeEach(() => {
    out.reset();
    drawn = [];
    process.stdout.write = ((text: string) => drawn.push(text) > 0) as typeof process.stdout.write;
    for (const s of streams) Object.defineProperty(s, "isTTY", { configurable: true, value: true });
  });
  afterEach(() => {
    clearFixture();
    process.stdout.write = write;
    process.exitCode = exitCode ?? 0;
    streams.forEach((s, i) => {
      const was = before[i];
      if (was === undefined) Reflect.deleteProperty(s, "isTTY");
      else Object.defineProperty(s, "isTTY", was);
    });
  });

  /** A gateway that accepts the sync and answers `connector.status` with `looks`, the last one again. */
  function gateway(looks: object[], onLook: () => void = () => undefined): void {
    let n = 0;
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: async (method: string) => {
          if (method === "connector.sync") return { ok: true, accepted: true };
          onLook();
          return looks[Math.min(n++, looks.length - 1)];
        },
        connect: () => {},
        disconnect: () => {},
      },
    });
  }

  test("the line is drawn in place, removed, and followed by the result", async () => {
    const working = at({ phase: "working", startedAt: Date.now(), itemsSaved: 7 });
    gateway([OK, working, { ...OK, telemetry: [] }]);
    await runConnector(["sync", "jira"]);
    expect(drawn.every((text) => text.startsWith(CLEAR))).toBe(true);
    expect(drawn.join("")).toContain("7 items");
    expect(drawn.at(-1)).toBe(CLEAR);
    expect(out.stdout).toMatch(/^Synced: jira {3}7 items/);
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("a failed sync removes the line and ends as an error", async () => {
    gateway([OK, { ...OK, status: "error", lastError: "the disk is full" }]);
    await expect(runConnector(["sync", "jira"])).rejects.toThrow(
      /jira did not finish .*disk is full/,
    );
    expect(drawn.at(-1)).toBe(CLEAR);
    expect(out.stdout).toBe("");
  });

  test("Ctrl+C says that the sync goes on, exits with 130 and leaves no listener", async () => {
    const listeners = process.listenerCount("SIGINT");
    let looks = 0;
    gateway([OK, at({ phase: "working", startedAt: Date.now(), itemsSaved: 1 })], () => {
      if (++looks === 2) setTimeout(() => process.emit("SIGINT"), 5);
    });
    await runConnector(["sync", "jira"]);
    expect(out.stdout).toContain("Stopped watching. The sync of jira goes on.");
    expect(process.exitCode).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });
});
