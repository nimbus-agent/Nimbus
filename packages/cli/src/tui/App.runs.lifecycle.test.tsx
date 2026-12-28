/** Runs and keys that meet in the same moment: stops, late answers, held Ctrl+C and Esc. */
import { describe, expect, test } from "bun:test";

import { CTRL_C_QUIET_MS, ESC_WAIT_MS } from "./constants.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  setupAppLifecycleTests,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";
import { FakeClock } from "./testing/fake-clock.ts";

const { renderApp } = setupAppLifecycleTests();

const SEND = { requestId: "r1", prompt: "Send it?", actionType: "x.send" };
const NEXT = { requestId: "r2", prompt: "Post it?", actionType: "x.post" };

/** A gateway whose answers to `engine.askStream` the test settles by hand. */
class AskingStub extends StubIpcClient {
  readonly asks: PromiseWithResolvers<unknown>[] = [];

  override call<T>(method: string, params?: unknown): Promise<T> {
    if (method !== "engine.askStream") {
      return super.call<T>(method, params);
    }
    this.calls.push({ method, params });
    const ask = Promise.withResolvers<unknown>();
    this.asks.push(ask);
    return ask.promise as Promise<T>;
  }
}

const results = { ...BASE_RESULTS, "engine.cancelStream": {} };

async function start(stub: StubIpcClient = new StubIpcClient({ results })) {
  const clock = new FakeClock();
  const app = renderApp(stub, WIDE, clock);
  await flush();
  return { stub, app, clock };
}

const sent = (stub: StubIpcClient, method: string): unknown[] =>
  stub.calls.filter((c) => c.method === method).map((c) => c.params);

const lines = (frame: string, text: string): number =>
  frame.split("\n").filter((l) => l.includes(text)).length;

describe("a held Ctrl+C", () => {
  for (const firstRepeat of [250, 500, 1_000]) {
    for (const [while_, stub] of [
      ["an answer runs", () => new StubIpcClient({ results })],
      ["a question is being sent", () => new AskingStub({ results })],
    ] as const) {
      test(`repeating from ${String(firstRepeat)} ms on while ${while_} does not exit`, async () => {
        const { app, clock } = await start(stub());
        app.type("question\r");
        await flush();
        app.type("\x03");
        clock.advance(firstRepeat);
        for (let held = 0; held < 5_000; held += 30) {
          app.type("\x03");
          clock.advance(30);
        }
        await flush();
        expect(app.exits()).toBe(0);
      });
    }
  }

  test("a pause of 400 ms between two repeats, as a busy computer makes, does not exit", async () => {
    const { app, clock } = await start();
    app.type("question\r");
    await flush();
    app.type("\x03");
    clock.advance(500);
    for (let held = 0; held < 3_000; held += 30) {
      app.type("\x03");
      clock.advance(held === 1_500 ? 400 : 30);
    }
    await flush();
    expect(app.exits()).toBe(0);
  });

  test("once it has been let go, two presses exit again", async () => {
    const { app, clock } = await start();
    app.type("question\r");
    await flush();
    app.type("\x03");
    clock.advance(1_100);
    app.type("\x03");
    clock.advance(CTRL_C_QUIET_MS);
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(1);
  });

  test("any other key ends the time in which it is ignored", async () => {
    const { app } = await start();
    app.type("question\r");
    await flush();
    app.type("\x03");
    app.type("x");
    app.type("\x03");
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(1);
  });

  test("Ctrl+C, a request, Ctrl+C and one more 1.7 s after the first leave the app open", async () => {
    const { stub, app, clock } = await start();
    app.type("\x03");
    stub.emit("consent.request", SEND);
    clock.advance(100);
    app.type("\x03");
    clock.advance(1_600);
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(0);
  });

  test("a request that comes 300 ms after a stop is declined at once", async () => {
    const { stub, app, clock } = await start();
    app.type("question\r");
    await flush();
    app.type("\x03");
    clock.advance(300);
    stub.emit("consent.request", SEND);
    app.type("\x03");
    await flush();
    expect(sent(stub, "consent.respond")).toEqual([
      { requestId: "r1", approved: false, answerSource: "human" },
    ]);
  });

  test("a new question after a stop can be stopped again at once", async () => {
    const stub = new AskingStub({ results });
    const { app } = await start(stub);
    app.type("one\r");
    await flush();
    app.type("\x03");
    app.type("two\r");
    await flush();
    app.type("\x03");
    await flush();
    expect(lines(app.frame(), "canceled by user")).toBe(2);
    expect(app.exits()).toBe(0);
  });
});

describe("the same moment", () => {
  test("a question, Enter and Ctrl+C in one chunk stop that question and do not exit", async () => {
    const stub = new AskingStub({ results });
    const { app } = await start(stub);
    app.type("hi\r\x03");
    await flush();
    stub.asks[0]?.resolve({ streamId: "s-late" });
    await flush();
    expect(sent(stub, "engine.cancelStream")).toEqual([{ streamId: "s-late" }]);
    expect(app.frame()).toContain("(canceled by user)");
    expect(app.exits()).toBe(0);
  });

  test("two Enters in one chunk ask once, under the header", async () => {
    const stub = new AskingStub({ results });
    const { app } = await start(stub);
    app.type("hi\r\r");
    await flush();
    expect(sent(stub, "engine.askStream")).toHaveLength(1);
    const frame = app.frame();
    expect(frame.indexOf("✻ Nimbus")).toBeGreaterThan(-1);
    expect(frame.indexOf("✻ Nimbus")).toBeLessThan(frame.indexOf("> hi"));
  });

  test("a request and Ctrl+C before the next drawing send one refusal", async () => {
    const { stub, app } = await start();
    stub.emit("consent.request", SEND);
    app.type("\x03");
    await flush();
    expect(sent(stub, "consent.respond")).toHaveLength(1);
    expect(lines(app.frame(), "✗ rejected x.send")).toBe(1);
  });

  test("Esc at an answer, then a request within 50 ms: the run stops and the request is declined", async () => {
    const { stub, app, clock } = await start();
    app.type("hi\r");
    await flush();
    app.type("\x1b");
    stub.emit("consent.request", SEND);
    clock.advance(ESC_WAIT_MS);
    await flush();
    expect(sent(stub, "engine.cancelStream")).toEqual([{ streamId: "s-test" }]);
    expect(sent(stub, "consent.respond")).toEqual([
      { requestId: "r1", approved: false, answerSource: "human" },
    ]);
    expect(app.frame()).toContain("Stopped. Press Ctrl+C twice to exit");
  });

  test("Esc at a request that times out while the next comes does not reject the next", async () => {
    const { stub, app, clock } = await start();
    app.type("hi\r");
    await flush();
    stub.emit("consent.request", SEND);
    await flush();
    app.type("\x1b");
    stub.emit("engine.streamDone", { streamId: "s-test" });
    stub.emit("consent.request", NEXT);
    clock.advance(ESC_WAIT_MS);
    await flush();
    expect(sent(stub, "consent.respond")).toEqual([]);
    expect(app.frame()).toContain("Approve (a)");
  });

  test("a request that goes with its run gives the keys back to the input box", async () => {
    const { stub, app } = await start();
    app.type("hi\r");
    await flush();
    stub.emit("consent.request", SEND);
    stub.emit("engine.streamDone", { streamId: "s-test" });
    app.type("again");
    await flush();
    expect(app.frame()).toContain("> again");
  });
});

describe("a stopped question that settles late", () => {
  test.each([
    ["its id", (ask: PromiseWithResolvers<unknown>) => ask.resolve({ streamId: "old" })],
    ["its error", (ask: PromiseWithResolvers<unknown>) => ask.reject(new Error("too late"))],
  ])("after the next question started, %s changes nothing on screen", async (_label, settle) => {
    const stub = new AskingStub({ results });
    const { app } = await start(stub);
    app.type("one\r");
    await flush();
    app.type("\x03");
    app.type("two\r");
    await flush();
    const first = stub.asks[0];
    if (first !== undefined) settle(first);
    await flush();
    const frame = app.frame();
    expect(frame).toContain("Thinking…");
    expect(frame).not.toContain("Gateway disconnected");
    expect(lines(frame, "canceled by user")).toBe(1);
  });
});

describe("while the gateway is gone", () => {
  test("Ctrl+C leaves without starting the polls again, and the banner stays", async () => {
    const stub = new StubIpcClient({
      results,
      errors: { "engine.askStream": new Error("gone") },
    });
    const { app } = await start(stub);
    app.type("hi\r");
    await flush();
    const polls = sent(stub, "connector.listStatus").length;
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(1);
    expect(sent(stub, "connector.listStatus")).toHaveLength(polls);
    expect(app.frame()).toContain("Gateway disconnected");
  });
});
