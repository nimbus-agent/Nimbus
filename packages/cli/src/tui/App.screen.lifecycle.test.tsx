/** What is on the screen: its order, its height, the header, the working line and cleaning. */
import { describe, expect, test } from "bun:test";

import { HEADER_WAIT_MS, WORKING_TICK_MS } from "./constants.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
  type TerminalSize,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";
import { FakeClock } from "./testing/fake-clock.ts";
import { modelOf } from "./use-gateway-events.ts";
import { localityOf, questionRoute } from "./use-header.ts";

const { renderApp } = setupAppLifecycleTests();

const ESCAPE = String.fromCharCode(0x1b);

const ROUTER = {
  decisions: { agent_step: { providerId: "ollama", modelName: "qwen3:14b", isAvailable: true } },
};
const ROUTES = {
  routes: [{ providerId: "ollama", modelName: "qwen3:14b", isLocal: true }],
};

const NAMED = {
  ...BASE_RESULTS,
  "diag.getVersion": { version: "12.24.0" },
  "llm.getRouterStatus": ROUTER,
  "llm.status": ROUTES,
};

async function start(
  results: Record<string, unknown> = NAMED,
  size: TerminalSize = WIDE,
  stub: StubIpcClient = new StubIpcClient({ results }),
) {
  const clock = new FakeClock();
  const app = renderApp(stub, size, clock);
  await flush();
  return { stub, app, clock };
}

async function ask(app: ReturnType<typeof renderApp>, text = "question"): Promise<void> {
  app.type(`${text}\r`);
  await flush();
}

const token = (stub: StubIpcClient, text: string): void => {
  stub.emit("engine.streamToken", { streamId: "s-test", text });
};

describe("the order on screen", () => {
  test("header, question, answer, model line, input box, status line", async () => {
    const { stub, app, clock } = await start();
    await ask(app, "which pull requests need me?");
    clock.advance(14_000);
    token(stub, "You have **two**:\n\n- #2685 `Sonar`\n");
    stub.emit("engine.streamDone", {
      streamId: "s-test",
      meta: { modelUsed: "qwen3:14b", isLocal: true },
    });
    await flush();
    const frame = app.frame();
    const at = [
      "✻ Nimbus 12.24.0 · qwen3:14b (on this computer)",
      "> which pull requests need me?",
      "● You have two:",
      "  • #2685 Sonar",
      "qwen3:14b · on this computer · 14s",
      "╭",
      "Ctrl+C twice to exit",
    ].map((part) => frame.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(frame).not.toContain("**");
  });

  test("the running answer and the working line stand above the input box", async () => {
    const { stub, app, clock } = await start();
    await ask(app);
    let frame = app.frame();
    expect(frame).toContain("Thinking… (0s · Ctrl+C to stop)");
    token(stub, "Half an answ");
    clock.advance(3_000 + WORKING_TICK_MS);
    await flush();
    frame = app.frame();
    expect(frame).toContain("Answering… (3s · Ctrl+C to stop)");
    expect(frame.indexOf("● Half an answ")).toBeGreaterThan(-1);
    expect(frame.indexOf("● Half an answ")).toBeLessThan(frame.indexOf("Answering…"));
    expect(frame.indexOf("Answering…")).toBeLessThan(frame.indexOf("╭"));
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    expect(app.frame()).not.toContain("Answering…");
  });

  test("a request in the middle of a line: the text so far stands above the prompt", async () => {
    const { stub, app } = await start();
    await ask(app);
    token(stub, "I will ask");
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    const frame = app.frame();
    expect(frame).not.toContain("Thinking…");
    expect(frame).not.toContain("Answering…");
    expect(frame.indexOf("● I will ask")).toBeGreaterThan(-1);
    expect(frame.indexOf("● I will ask")).toBeLessThan(frame.indexOf("Send it?"));
  });
});

describe("the height of the live area", () => {
  const LONG = Array.from({ length: 200 }, (_, i) => `line ${String(i)} ${"x".repeat(150)}`).join(
    "\n",
  );

  /**
   * The live area runs from the "lines above" row to the end of the frame, with a blank line over
   * it when the answer starts there.
   */
  function liveRows(frame: string, margin = 1): number {
    const all = frame.split("\n");
    const above = all.findLastIndex((l) => l.includes("lines above"));
    expect(above).toBeGreaterThan(-1);
    return all.length - above + margin;
  }

  const heights = Array.from({ length: 21 }, (_, i) => 20 + i);

  test.each(heights)(
    "%i rows: a long answer with six lines typed, then an approval",
    async (rows) => {
      const { stub, app } = await start(NAMED, { columns: 40, rows });
      await ask(app);
      token(stub, LONG);
      await flush();
      expect(liveRows(app.frame())).toBe(rows - 1);

      app.type("\x1b[200~1\n2\n3\n4\n5\n6\n7\n8\x1b[201~\r");
      await flush();
      expect(app.frame()).toContain("Wait for the answer");
      expect(liveRows(app.frame())).toBe(rows - 1);

      stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
      token(stub, LONG);
      await flush();
      expect(app.frame()).toContain("Approve (a)");
      // Text that goes on after what was printed has no blank line of its own.
      expect(liveRows(app.frame(), 0)).toBe(rows - 1);
    },
  );

  test("six lines of input show around the cursor, fewer in a short terminal", async () => {
    const { app } = await start(NAMED, { columns: 80, rows: 40 });
    app.type("\x1b[200~l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\x1b[201~");
    await flush();
    expect(app.frame()).not.toContain("l2");
    expect(app.frame()).toContain("l3");
    app.resize({ columns: 80, rows: 20 });
    await flush();
    expect(app.frame()).not.toContain("l5");
    expect(app.frame()).toContain("l6");
  });
});

describe("the header", () => {
  test("waits at most a second for calls that hang; the input box does not wait", async () => {
    class Hanging extends StubIpcClient {
      override call<T>(method: string, params?: unknown): Promise<T> {
        return method === "diag.getVersion" || method === "llm.getRouterStatus"
          ? new Promise<T>(() => undefined)
          : super.call<T>(method, params);
      }
    }
    const { app, clock } = await start(NAMED, WIDE, new Hanging({ results: NAMED }));
    expect(app.frame()).toContain("╭");
    expect(app.frame()).not.toContain("Nimbus");
    clock.advance(HEADER_WAIT_MS);
    await flush();
    expect(app.frame()).toContain("✻ Nimbus");
  });

  test("knows nothing when the calls fail", async () => {
    const { app } = await start(BASE_RESULTS);
    expect(app.frame().split("\n")[0]?.trim()).toBe("✻ Nimbus");
  });

  test("a model name with a line break stays on one row", async () => {
    const { app } = await start({
      ...NAMED,
      "llm.getRouterStatus": {
        decisions: {
          agent_step: {
            providerId: "ollama",
            modelName: `evil\n${ESCAPE}[2Jname`,
            isAvailable: true,
          },
        },
      },
    });
    expect(app.frame()).toContain("✻ Nimbus 12.24.0 · evil[2Jname");
  });

  test("the fallback is named when the preferred route is down, with its own place", () => {
    const fallback = { providerId: "openai", modelName: "gpt" };
    const route = questionRoute({
      decisions: { agent_step: { ...ROUTER.decisions.agent_step, isAvailable: false, fallback } },
    });
    expect(route).toEqual(fallback);
    expect(localityOf(ROUTES, fallback)).toBeUndefined();
    expect(questionRoute({ decisions: {} })).toBeUndefined();
    expect(questionRoute(null)).toBeUndefined();
  });

  test("odd stream meta counts as absent", () => {
    expect(modelOf({ modelUsed: "m", isLocal: "yes" })).toEqual({ name: "m", isLocal: undefined });
    for (const meta of [undefined, null, {}, { modelUsed: 3 }, { modelUsed: "default" }]) {
      expect(modelOf(meta)).toBeUndefined();
    }
  });
});

describe("the status line", () => {
  test("says when connector status is unavailable, never a count", async () => {
    const { app } = await start({ "watcher.list": { watchers: [] } });
    expect(app.frame()).toContain("connector status unavailable");
    expect(app.frame()).not.toContain("connectors ok");
  });

  test("leaves the right part out when both do not fit", async () => {
    const { app } = await start(NAMED, { columns: 40, rows: 30 });
    expect(app.frame()).toContain("Ctrl+C twice to exit");
    expect(app.frame()).not.toContain("connectors ok");
  });
});

describe("cleaning", () => {
  test("no control character of the live text or of an error reaches the screen", async () => {
    const { stub, app } = await start();
    await ask(app);
    token(stub, `live${ESCAPE}]0;title${String.fromCharCode(7)}`);
    await flush();
    expect(app.frame()).toContain("● live]0;title");
    stub.emit("engine.streamError", { streamId: "s-test", error: `bad${ESCAPE}[2J` });
    await flush();
    expect(app.frame()).toContain("❌ bad[2J");
  });
});
