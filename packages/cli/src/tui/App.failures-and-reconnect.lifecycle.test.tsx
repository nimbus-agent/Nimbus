import { describe, expect, jest, test } from "bun:test";
import { JsonRpcError } from "@nimbus-dev/client";
import {
  CANCEL_HINT_DURATION_MS,
  CTRL_C_IGNORE_MS,
  DOUBLE_CTRL_C_WINDOW_MS,
  RECONNECT_BACKOFF_MS,
  STOP_CONFIRM_WAIT_MS,
} from "./constants.ts";
import { type StubClientOptions, StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  type RenderedApp,
  setupAppLifecycleTests,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";
import { FakeClock } from "./testing/fake-clock.ts";

const CANCEL_HINT = "Press Ctrl+C again to exit";
const DISCONNECTED_BANNER = "Gateway disconnected";

const { renderApp } = setupAppLifecycleTests();

/** A stub whose `connect()` follows a script — the reconnect loop's only gateway touch-point. */
class ScriptedConnectStub extends StubIpcClient {
  connectCalls = 0;
  private readonly script: ReadonlyArray<() => Promise<void>>;

  constructor(options: StubClientOptions, script: ReadonlyArray<() => Promise<void>> = []) {
    super(options);
    this.script = script;
  }

  override connect(): Promise<void> {
    const step = this.script[this.connectCalls];
    this.connectCalls += 1;
    return step === undefined ? Promise.resolve() : step();
  }
}

/** A gateway whose every `engine.askStream` dies with a transport error. */
function droppingStub(script: ReadonlyArray<() => Promise<void>> = []): ScriptedConnectStub {
  return new ScriptedConnectStub(
    { results: BASE_RESULTS, errors: { "engine.askStream": new Error("ECONNRESET") } },
    script,
  );
}

/** A gateway whose `engine.askStream` rejects with a bare string rather than an Error. */
class NonErrorRejectingStub extends StubIpcClient {
  override call<T>(method: string, params?: unknown): Promise<T> {
    if (method === "engine.askStream") {
      this.calls.push({ method, params });
      return Promise.reject("socket hang up");
    }
    return super.call<T>(method, params);
  }
}

describe("failure arms of submit, stream and consent", () => {
  test("a non-Error submit rejection is logged as its text and drops to the disconnected state", async () => {
    const app = renderApp(new NonErrorRejectingStub({ results: BASE_RESULTS }));
    await flush();
    app.type("hello\r");
    await flush();
    expect(app.logs.filter((l) => l.fields["event"] === "tui.submit.error")).toEqual([
      {
        level: "debug",
        fields: { event: "tui.submit.error", err: "socket hang up" },
        msg: "submit failed",
      },
    ]);
    expect(app.frame()).toContain(DISCONNECTED_BANNER);
  });

  test("a question that the gateway refuses shows its reason, and the connection stays", async () => {
    const refusal = new JsonRpcError("no model is set up", -32000, undefined);
    const app = renderApp(
      new StubIpcClient({ results: BASE_RESULTS, errors: { "engine.askStream": refusal } }),
    );
    await flush();
    app.type("hello\r");
    await flush();
    expect(app.frame()).toContain("❌ no model is set up");
    expect(app.frame()).not.toContain("disconnected");
    expect(app.frame()).toContain("│ >");
  });

  test("a stream error after partial output keeps the partial text, marked as an error", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    app.type("question\r");
    await flush();
    stub.emit("engine.streamToken", { streamId: "s-test", text: "partial answer" });
    stub.emit("engine.streamError", { streamId: "s-test", error: "upstream reset" });
    await flush();
    const frame = app.frame();
    expect(frame).toContain("● partial answer");
    expect(frame).toContain("❌ upstream reset");
    expect(frame.indexOf("partial answer")).toBeLessThan(frame.indexOf("upstream reset"));
    expect(frame.split("\n").filter((l) => l.includes("partial answer"))).toHaveLength(1);
    expect(frame).toContain("│ >");
  });
});

describe("Ctrl+C", () => {
  test("the press-again hint clears after CANCEL_HINT_DURATION_MS", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }));
    await flush();
    jest.useFakeTimers();
    app.type("\x03");
    await flush();
    expect(app.frame()).toContain(CANCEL_HINT);
    jest.advanceTimersByTime(CANCEL_HINT_DURATION_MS - 1);
    await flush();
    expect(app.frame()).toContain(CANCEL_HINT);
    jest.advanceTimersByTime(1);
    await flush();
    expect(app.frame()).not.toContain(CANCEL_HINT);
    expect(app.exits()).toBe(0);
  });

  test("Ctrl+C mid-stream stops the model, and that stream's late tokens and its end are ignored", async () => {
    const stub = new StubIpcClient({
      results: { ...BASE_RESULTS, "engine.cancelStream": { ok: true } },
    });
    const app = renderApp(stub);
    await flush();
    jest.useFakeTimers();
    app.type("long question\r");
    await flush();
    stub.emit("engine.streamToken", { streamId: "s-test", text: "partial" });
    await flush();
    app.type("\x03");
    await flush();
    expect(app.frame()).toContain("(canceled by user)");
    expect(stub.calls.filter((c) => c.method === "engine.cancelStream")).toEqual([
      { method: "engine.cancelStream", params: { streamId: "s-test" } },
    ]);

    // What was already on its way when the gateway was told is not listened to.
    stub.emit("engine.streamToken", { streamId: "s-test", text: " LATE-TOKEN" });
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    const frame = app.frame();
    expect(frame).not.toContain("LATE-TOKEN");
    // What arrived before the cancel is kept, once.
    expect(frame.split("\n").filter((l) => l.includes("partial"))).toHaveLength(1);
    expect(frame.indexOf("partial")).toBeLessThan(frame.indexOf("(canceled by user)"));
    expect(app.exits()).toBe(0);
  });

  test("Ctrl+C says so when the gateway could not be told to stop", async () => {
    const stub = new StubIpcClient({
      results: BASE_RESULTS,
      errors: { "engine.cancelStream": new Error("socket closed") },
    });
    const app = renderApp(stub);
    await flush();
    app.type("long question\r");
    await flush();
    app.type("\x03");
    await flush();
    expect(app.frame()).toContain("(canceled by user)");
    expect(app.frame()).toContain("The model could not be stopped");
  });

  test("Ctrl+C with no answer under way tells the gateway nothing", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    app.type("\x03");
    await flush();
    expect(stub.calls.map((c) => c.method)).not.toContain("engine.cancelStream");
  });

  test("Ctrl+C while an approval is open declines it and stops the model", async () => {
    const stub = new StubIpcClient({
      results: { ...BASE_RESULTS, "engine.cancelStream": { ok: true }, "consent.respond": {} },
    });
    const app = renderApp(stub);
    await flush();
    app.type("do it\r");
    await flush();
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    expect(app.frame()).toContain("Send it?");
    app.type("\x03");
    await flush();
    const sent = stub.calls.filter((c) => /cancelStream|consent\.respond/.test(c.method));
    expect(sent).toEqual([
      { method: "engine.cancelStream", params: { streamId: "s-test" } },
      {
        method: "consent.respond",
        params: { requestId: "r1", approved: false, answerSource: "human" },
      },
    ]);
    expect(app.frame()).not.toContain("Approve (a)");
    expect(app.frame()).toContain("✗ rejected x.send");
    expect(app.frame()).toContain("│ >");
    expect(app.exits()).toBe(0);
  });

  test("an approval that is open with no answer under way is declined too", async () => {
    const stub = new StubIpcClient({ results: { ...BASE_RESULTS, "consent.respond": {} } });
    const app = renderApp(stub);
    await flush();
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    app.type("\x03");
    await flush();
    expect(stub.calls.find((c) => c.method === "consent.respond")?.params).toMatchObject({
      requestId: "r1",
      approved: false,
    });
    expect(app.frame()).not.toContain("Approve (a)");
  });

  test("a press before a question does not make the one that stops it an exit", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const app = renderApp(stub);
    await flush();
    app.type("\x03");
    await flush();
    expect(app.frame()).toContain(CANCEL_HINT);
    app.type("long question\r");
    await flush();
    expect(app.frame()).not.toContain(CANCEL_HINT);
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(0);
    expect(stub.calls.some((c) => c.method === "engine.cancelStream")).toBe(true);
  });

  /** Past the time in which a Ctrl+C that follows a stop is ignored. */
  async function pressTwiceLater(app: RenderedApp, clock: FakeClock): Promise<void> {
    await flush();
    clock.advance(CTRL_C_IGNORE_MS);
    app.type("\x03");
    app.type("\x03");
    await flush();
  }

  test("an exit waits for the gateway to take the answer to an open approval, and happens once", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const call = stub.call.bind(stub);
    const taken = Promise.withResolvers<unknown>();
    stub.call = ((method: string, params?: unknown) =>
      method === "consent.respond" ? taken.promise : call(method, params)) as typeof stub.call;
    const clock = new FakeClock();
    const app = renderApp(stub, WIDE, clock);
    await flush();
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    app.type("\x03");
    await pressTwiceLater(app, clock);
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(0);
    taken.resolve({});
    await flush();
    expect(app.exits()).toBe(1);
    clock.advance(STOP_CONFIRM_WAIT_MS);
    await flush();
    expect(app.exits()).toBe(1);
  });

  test("an approval that comes just after a first press is declined, and does not exit", async () => {
    const stub = new StubIpcClient({ results: { ...BASE_RESULTS, "consent.respond": {} } });
    const app = renderApp(stub);
    await flush();
    app.type("\x03");
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    app.type("\x03");
    await flush();
    expect(stub.calls.find((c) => c.method === "consent.respond")?.params).toMatchObject({
      requestId: "r1",
      approved: false,
    });
    expect(app.exits()).toBe(0);
    expect(app.frame()).toContain("Stopped. Press Ctrl+C twice to exit");
  });

  test("a question stopped before its answer began is stopped when it begins, also on the way out", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const call = stub.call.bind(stub);
    const asked = Promise.withResolvers<unknown>();
    stub.call = ((method: string, params?: unknown) =>
      method === "engine.askStream" ? asked.promise : call(method, params)) as typeof stub.call;
    const clock = new FakeClock();
    const app = renderApp(stub, WIDE, clock);
    await flush();
    app.type("long question\r");
    await flush();
    app.type("\x03");
    await pressTwiceLater(app, clock);
    expect(app.exits()).toBe(0);
    asked.resolve({ streamId: "late" });
    await flush();
    expect(stub.calls.find((c) => c.method === "engine.cancelStream")?.params).toEqual({
      streamId: "late",
    });
    expect(app.exits()).toBe(1);
    expect(
      app
        .frame()
        .split("\n")
        .filter((l) => l.includes("canceled by user")),
    ).toHaveLength(1);
  });

  test("Esc rejects the one request on screen and the run goes on", async () => {
    const stub = new StubIpcClient({ results: { ...BASE_RESULTS, "consent.respond": {} } });
    const clock = new FakeClock();
    const app = renderApp(stub, WIDE, clock);
    await flush();
    app.type("long question\r");
    await flush();
    stub.emit("consent.request", { requestId: "r1", prompt: "Send it?", actionType: "x.send" });
    await flush();
    app.type("\x1b");
    clock.advance(50);
    await flush();
    const told = stub.calls.map((c) => c.method);
    expect(stub.calls.filter((c) => c.method === "consent.respond").map((c) => c.params)).toEqual([
      { requestId: "r1", approved: false, answerSource: "human" },
    ]);
    expect(told).not.toContain("engine.cancelStream");
    expect(app.frame()).toContain("Thinking…");
    expect(app.exits()).toBe(0);
  });

  test("two presses in one go stop once and do not exit", async () => {
    const stub = new StubIpcClient({ results: { ...BASE_RESULTS, "engine.cancelStream": {} } });
    const app = renderApp(stub);
    await flush();
    app.type("long question\r");
    await flush();
    app.type("\x03\x03");
    await flush();
    expect(stub.calls.filter((c) => c.method === "engine.cancelStream")).toHaveLength(1);
    expect(app.exits()).toBe(0);
  });

  test("an exit goes on after a short wait when the gateway does not answer", async () => {
    const stub = new StubIpcClient({ results: BASE_RESULTS });
    const call = stub.call.bind(stub);
    stub.call = ((method: string, params?: unknown) =>
      method === "engine.cancelStream"
        ? new Promise(() => undefined)
        : call(method, params)) as typeof stub.call;
    const clock = new FakeClock();
    const app = renderApp(stub, WIDE, clock);
    await flush();
    app.type("long question\r");
    await flush();
    app.type("\x03");
    await pressTwiceLater(app, clock);
    expect(app.exits()).toBe(0);
    clock.advance(STOP_CONFIRM_WAIT_MS);
    await flush();
    expect(app.exits()).toBe(1);
  });

  test("only a second press inside DOUBLE_CTRL_C_WINDOW_MS exits", async () => {
    const app = renderApp(new StubIpcClient({ results: BASE_RESULTS }));
    await flush();
    jest.useFakeTimers();
    app.type("\x03");
    jest.advanceTimersByTime(DOUBLE_CTRL_C_WINDOW_MS);
    app.type("\x03");
    await flush();
    // Exactly at the window's edge is too late: it counts as a fresh first press.
    expect(app.exits()).toBe(0);
    expect(app.frame()).toContain(CANCEL_HINT);
    jest.advanceTimersByTime(DOUBLE_CTRL_C_WINDOW_MS - 1);
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(1);
  });
});

describe("reconnect loop", () => {
  const [FIRST_BACKOFF_MS, SECOND_BACKOFF_MS] = RECONNECT_BACKOFF_MS;

  /** Mount, then lose the gateway on a submit — with fake timers already in charge. */
  async function disconnectedApp(stub: ScriptedConnectStub): Promise<RenderedApp> {
    const app = renderApp(stub);
    await flush();
    jest.useFakeTimers();
    app.type("hi\r");
    await flush();
    expect(app.frame()).toContain(DISCONNECTED_BANNER);
    return app;
  }

  test("reconnects once the first backoff step elapses — not before — and clears the banner", async () => {
    const stub = droppingStub();
    const app = await disconnectedApp(stub);
    jest.advanceTimersByTime(FIRST_BACKOFF_MS - 1);
    await flush();
    expect(stub.connectCalls).toBe(0);
    jest.advanceTimersByTime(1);
    await flush();
    expect(stub.connectCalls).toBe(1);
    expect(app.frame()).not.toContain(DISCONNECTED_BANNER);
    expect(app.frame()).toContain("│ >");
  });

  test("one Ctrl+C exits while disconnected, as the banner says", async () => {
    const app = await disconnectedApp(droppingStub());
    app.type("\x03");
    await flush();
    expect(app.exits()).toBe(1);
  });

  test("a failed attempt retries on the next, longer step; a later drop starts from the first step again", async () => {
    const stub = droppingStub([() => Promise.reject(new Error("ECONNREFUSED"))]);
    const app = await disconnectedApp(stub);
    jest.advanceTimersByTime(FIRST_BACKOFF_MS);
    await flush();
    expect(stub.connectCalls).toBe(1);
    expect(app.frame()).toContain(DISCONNECTED_BANNER);

    jest.advanceTimersByTime(SECOND_BACKOFF_MS - 1);
    await flush();
    expect(stub.connectCalls).toBe(1);
    jest.advanceTimersByTime(1);
    await flush();
    expect(stub.connectCalls).toBe(2);
    expect(app.frame()).not.toContain(DISCONNECTED_BANNER);

    // Reconnected: the backoff resets, so the next drop waits the FIRST step, not the third.
    app.type("again\r");
    await flush();
    expect(app.frame()).toContain(DISCONNECTED_BANNER);
    jest.advanceTimersByTime(FIRST_BACKOFF_MS);
    await flush();
    expect(stub.connectCalls).toBe(3);
    expect(app.frame()).not.toContain(DISCONNECTED_BANNER);
  });

  test("unmounting during a backoff wait cancels the pending attempt", async () => {
    const stub = droppingStub();
    const app = await disconnectedApp(stub);
    app.unmount();
    jest.advanceTimersByTime(RECONNECT_BACKOFF_MS.reduce((a, b) => a + b, 0));
    await flush();
    expect(stub.connectCalls).toBe(0);
  });

  test("a connect that fails after unmount schedules no further attempt", async () => {
    let failConnect: (reason: Error) => void = () => undefined;
    const stub = droppingStub([
      () =>
        new Promise<void>((_resolve, reject) => {
          failConnect = reject;
        }),
    ]);
    const app = await disconnectedApp(stub);
    jest.advanceTimersByTime(FIRST_BACKOFF_MS);
    await flush();
    expect(stub.connectCalls).toBe(1);

    app.unmount();
    failConnect(new Error("ECONNREFUSED"));
    await flush();
    // No retry timer was even armed …
    expect(jest.getTimerCount()).toBe(0);
    // … so however long we wait, nothing reconnects.
    jest.advanceTimersByTime(RECONNECT_BACKOFF_MS.reduce((a, b) => a + b, 0));
    await flush();
    expect(stub.connectCalls).toBe(1);
  });
});
