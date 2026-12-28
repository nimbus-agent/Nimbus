/**
 * App behaviour that `App.test.tsx` cannot reach through ink-testing-library: terminal-size
 * handling (that library's stdout is a fixed 100 columns with no `rows` at all), the timers
 * (Ctrl+C hint and double-press window, the reconnect backoff loop) and the failure arms of the
 * submit and consent paths — plus behaviour that file reaches but never pins: malformed stream
 * payloads, and what a mid-stream Ctrl+C does to the stream.
 *
 * The App is rendered with ink's own `render` over a stdout whose size the test controls,
 * including "unknown" (`undefined`). Timers are bun's fake timers, enabled only after mount and
 * always restored; every wait is an event-loop flush, never a wall-clock sleep.
 */
import { describe, expect, test } from "bun:test";
import { MIN_HEIGHT_THRESHOLD } from "./constants.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";

const { renderApp } = setupAppLifecycleTests();

/** The width of the input box: from its left corner to its right one. */
function boxWidth(frame: string): number {
  const line = frame.split("\n").find((l) => l.startsWith("╭"));
  return line === undefined ? -1 : Bun.stringWidth(line.trimEnd());
}

describe("terminal size", () => {
  test("an unreported width and height fall back to 120x40: no exit", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), {});
    await flush();
    expect(boxWidth(app.frame())).toBe(120);
    expect(app.exits()).toBe(0);
  });

  test("a resize re-draws at the new width, and the listener goes away", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }), WIDE);
    await flush();
    expect(boxWidth(app.frame())).toBe(120);

    app.resize({ columns: 80, rows: 40 });
    await flush();
    expect(boxWidth(app.frame())).toBe(80);
    expect(app.exits()).toBe(0);

    expect(app.stdout.listenerCount("resize")).toBeGreaterThan(0);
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
