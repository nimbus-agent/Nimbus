/**
 * App behaviour that `App.test.tsx` cannot reach through ink-testing-library: terminal-size
 * handling (that library's stdout is a fixed 100 columns with no `rows` at all), the timers
 * (Ctrl+C hint and double-press window, the reconnect backoff loop) and the failure arms of the
 * submit and consent paths — plus behaviour that file reaches but never pins: malformed stream
 * payloads, the sub-task reset on a new query, and what a mid-stream Ctrl+C does to the stream.
 *
 * The App is rendered with ink's own `render` over a stdout whose size the test controls,
 * including "unknown" (`undefined`). Timers are bun's fake timers, enabled only after mount and
 * always restored; every wait is an event-loop flush, never a wall-clock sleep.
 */
import { describe, expect, test } from "bun:test";
import { MIN_HEIGHT_THRESHOLD, NARROW_LAYOUT_COLUMN_THRESHOLD } from "./constants.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";

const { renderApp } = setupAppLifecycleTests();

/** Column of the right pane's top-left border corner; -1 when the panes are not boxed. */
function borderColumn(frame: string): number {
  const line = frame.split("\n").find((l) => l.includes("┌"));
  return line === undefined ? -1 : line.indexOf("┌");
}

/** Where the boxed right pane starts for a terminal `cols` wide (the App's own clamp). */
function expectedBorderColumn(cols: number): number {
  return Math.min(Math.max(cols - 32, 40), 120);
}

describe("terminal size", () => {
  test("below the narrow threshold the status panes sit under the results, unboxed", async () => {
    const narrowCols = NARROW_LAYOUT_COLUMN_THRESHOLD - 20;
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), {
      columns: narrowCols,
      rows: 40,
    });
    await flush();
    const frame = app.frame();
    expect(borderColumn(frame)).toBe(-1);
    expect(frame).not.toContain("│");
    // Still all three panes — narrow changes the arrangement, not the content.
    expect(frame).toContain("Connectors");
    expect(frame).toContain("Watchers");
    expect(frame).toContain("Sub-Tasks");
  });

  test("exactly NARROW_LAYOUT_COLUMN_THRESHOLD columns is wide; one column fewer is narrow", async () => {
    // The edge itself, named here: App.test.tsx only pins it incidentally, because
    // ink-testing-library's fixed 100-column stdout happens to equal the threshold.
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), {
      columns: NARROW_LAYOUT_COLUMN_THRESHOLD,
      rows: 40,
    });
    await flush();
    expect(borderColumn(app.frame())).toBe(expectedBorderColumn(NARROW_LAYOUT_COLUMN_THRESHOLD));

    app.resize({ columns: NARROW_LAYOUT_COLUMN_THRESHOLD - 1, rows: 40 });
    await flush();
    expect(borderColumn(app.frame())).toBe(-1);
  });

  test("BUG-004: on a very wide terminal the left pane is capped, so the status pane sits beside it", async () => {
    // 250 columns was the reported terminal. Uncapped, the left pane would take 250 - 32 = 218
    // columns and push the status pane out to the far edge.
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), { columns: 250, rows: 40 });
    await flush();
    expect(borderColumn(app.frame())).toBe(120);
  });

  test("an unreported width and height fall back to 120x40: boxed layout, no exit", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), {});
    await flush();
    expect(borderColumn(app.frame())).toBe(expectedBorderColumn(120));
    expect(app.exits()).toBe(0);
  });

  test("a resize re-lays the panes out, and an unreported size falls back again", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), WIDE);
    await flush();
    expect(borderColumn(app.frame())).toBe(expectedBorderColumn(120));

    app.resize({ columns: 80, rows: 40 });
    await flush();
    expect(borderColumn(app.frame())).toBe(-1);

    app.resize({ columns: 150, rows: 40 });
    await flush();
    expect(borderColumn(app.frame())).toBe(expectedBorderColumn(150));

    app.resize({});
    await flush();
    expect(borderColumn(app.frame())).toBe(expectedBorderColumn(120));
    expect(app.exits()).toBe(0);

    // The resize listener goes away with the component.
    expect(app.stdout.listenerCount("resize")).toBe(1);
    app.unmount();
    expect(app.stdout.listenerCount("resize")).toBe(0);
  });

  test("a terminal shorter than MIN_HEIGHT_THRESHOLD at mount exits, logging the height", async () => {
    const rows = MIN_HEIGHT_THRESHOLD - 10;
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), { columns: 120, rows });
    await flush();
    expect(app.exits()).toBe(1);
    expect(app.logs.filter((l) => l.fields["event"] === "tui.short-terminal-exit")).toEqual([
      {
        level: "info",
        fields: { event: "tui.short-terminal-exit", rows },
        msg: "exiting for short terminal",
      },
    ]);
  });

  test("exactly MIN_HEIGHT_THRESHOLD rows is tall enough", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), {
      columns: 120,
      rows: MIN_HEIGHT_THRESHOLD,
    });
    await flush();
    expect(app.exits()).toBe(0);
    expect(app.logs.some((l) => l.fields["event"] === "tui.short-terminal-exit")).toBe(false);
  });

  test("a zero-row report means 'unknown', never 'too short' — a real short resize still exits", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), { columns: 120, rows: 0 });
    await flush();
    expect(app.exits()).toBe(0);

    app.resize({ columns: 120, rows: 0 });
    await flush();
    expect(app.exits()).toBe(0);

    app.resize({ columns: 120, rows: 5 });
    await flush();
    expect(app.exits()).toBe(1);
    expect(app.logs.filter((l) => l.fields["event"] === "tui.short-terminal-exit")).toEqual([
      {
        level: "info",
        fields: { event: "tui.short-terminal-exit", rows: 5 },
        msg: "exiting for short terminal",
      },
    ]);
  });
});

describe("NIMBUS_BENCH first-frame marker", () => {
  async function stderrWritesDuringMount(bench: string | undefined): Promise<string[]> {
    const saved = process.env["NIMBUS_BENCH"];
    if (bench === undefined) {
      Reflect.deleteProperty(process.env, "NIMBUS_BENCH");
    } else {
      process.env["NIMBUS_BENCH"] = bench;
    }
    const writes: string[] = [];
    const original = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }));
      await flush();
      // A re-render must not repeat it: the marker is for the FIRST frame only.
      app.resize({ columns: 110, rows: 40 });
      await flush();
    } finally {
      process.stderr.write = original;
      if (saved === undefined) {
        Reflect.deleteProperty(process.env, "NIMBUS_BENCH");
      } else {
        process.env["NIMBUS_BENCH"] = saved;
      }
    }
    return writes;
  }

  test("is written to stderr exactly once when NIMBUS_BENCH=1", async () => {
    const writes = await stderrWritesDuringMount("1");
    expect(writes.filter((w) => w === "[tui] first-frame\n")).toHaveLength(1);
  });

  test("is not written when NIMBUS_BENCH is unset or not '1'", async () => {
    expect(await stderrWritesDuringMount(undefined)).not.toContain("[tui] first-frame\n");
    expect(await stderrWritesDuringMount("true")).not.toContain("[tui] first-frame\n");
  });
});

describe("notification payload validation", () => {
  test("a batch whose requests hold a non-object entry is ignored; a valid one is shown", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    stub.emit("agent.hitlBatch", { batchId: "b-null", requests: [null] });
    stub.emit("agent.hitlBatch", { batchId: "b-str", requests: ["github.create_pr"] });
    stub.emit("agent.hitlBatch", {
      batchId: "b-mixed",
      requests: [{ actionId: "a-1", action: "github.create_pr", params: {} }, 42],
    });
    await flush();
    expect(app.frame()).not.toContain("consent required");
    expect(app.frame()).toContain("nimbus>");

    stub.emit("agent.hitlBatch", {
      batchId: "b-ok",
      requests: [{ actionId: "a-1", action: "github.create_pr", params: { repo: "acme/api" } }],
    });
    await flush();
    expect(app.frame()).toContain("consent required");
    expect(app.frame()).toContain("(1 of 1 pending)");
  });

  test("malformed stream notifications are ignored; the stream carries on to its real end", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    app.type("question\r");
    await flush();
    // Neither is a valid payload: a token with no text, an error with no message.
    stub.emit("engine.streamToken", { streamId: "s-test" });
    stub.emit("engine.streamError", { streamId: "s-test" });
    await flush();
    expect(app.frame()).not.toContain("undefined");
    expect(app.frame()).not.toContain("❌");

    // Still the same stream: its real token and its real end both land.
    stub.emit("engine.streamToken", { streamId: "s-test", text: "the real answer" });
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    const frame = app.frame();
    expect(frame.split("\n").filter((l) => l.includes("the real answer"))).toHaveLength(1);
    expect(frame).not.toContain("undefined");
    expect(frame).not.toContain("❌");
  });
});

describe("a new query", () => {
  test("clears the previous query's sub-tasks", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    stub.emit("agent.subTaskProgress", {
      subTaskId: "t-1",
      name: "scan-prs",
      status: "running",
      progress: 0.5,
    });
    await flush();
    expect(app.frame()).toContain("scan-prs");

    app.type("next question\r");
    await flush();
    expect(app.frame()).not.toContain("scan-prs");
    expect(app.frame()).toContain("No sub-tasks running yet");
  });
});
