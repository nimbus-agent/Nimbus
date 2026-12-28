import { describe, expect, test } from "bun:test";

import { CTRL_C_IGNORE_MS } from "./constants.ts";
import { type StubClientOptions, StubIpcClient } from "./test-helpers/stub-client.ts";
import {
  BASE_RESULTS,
  flush,
  type RenderedApp,
  setupAppLifecycleTests,
  type TerminalSize,
  WIDE,
} from "./testing/App.lifecycle.test-helpers.tsx";
import { FakeClock } from "./testing/fake-clock.ts";

const { renderApp } = setupAppLifecycleTests();

const RESULTS = {
  ...BASE_RESULTS,
  "connector.listStatus": [{ serviceId: "github", status: "ok", healthState: "healthy" }],
  "watcher.list": { watchers: [{ id: "w", name: "ci red", enabled: 1, last_fired_at: null }] },
  "agents.standup": { sessionId: "standup-1" },
  "engine.cancelStream": { ok: true },
};

const BRIEF = { sessionId: "standup-1", brief: "## Standup\n\n- merged **#2685**\n" };

/** A stub that answers `agents.standup` when the test says so. */
class HeldStandupStub extends StubIpcClient {
  private readonly held: Array<PromiseWithResolvers<unknown>> = [];

  override call<T>(method: string, params?: unknown): Promise<T> {
    if (method !== "agents.standup") {
      return super.call<T>(method, params);
    }
    this.calls.push({ method, params });
    const reply = Promise.withResolvers<unknown>();
    this.held.push(reply);
    return reply.promise as Promise<T>;
  }

  replyStandup(sessionId: string): void {
    this.held.shift()?.resolve({ sessionId });
  }
}

/** Sends the brief before the request's own reply is delivered, as one read can. */
class EarlyBriefStub extends StubIpcClient {
  override call<T>(method: string, params?: unknown): Promise<T> {
    const reply = super.call<T>(method, params);
    if (method === "agents.standup") {
      this.emit("standup.briefReady", { sessionId: "other", brief: "someone else's" });
      this.emit("standup.briefReady", BRIEF);
    }
    return reply;
  }
}

async function start<S extends StubIpcClient>(
  make: (options: StubClientOptions) => S,
  options: StubClientOptions = { results: RESULTS },
  size: TerminalSize = WIDE,
): Promise<{ stub: S; app: RenderedApp; clock: FakeClock; send: (line: string) => Promise<void> }> {
  const stub = make(options);
  const clock = new FakeClock();
  const app = renderApp(stub, size, clock);
  await flush();
  const send = async (line: string): Promise<void> => {
    app.type(`${line}\r`);
    await flush();
  };
  return { stub, app, clock, send };
}

const plain = (options: StubClientOptions): StubIpcClient => new StubIpcClient(options);
const count = (frame: string, part: string): number => frame.split(part).length - 1;

describe("the menu and the local commands", () => {
  test("typing / lists the commands above the box, filtered", async () => {
    const { app } = await start(plain);
    app.type("/");
    await flush();
    const open = app.frame();
    expect(open).toContain("❯ /help");
    expect(open.indexOf("/exit")).toBeLessThan(open.indexOf("╭"));
    app.type("w");
    await flush();
    expect(app.frame()).toContain("❯ /watchers");
    expect(app.frame()).not.toContain("/help");
  });

  test("/help, /connectors and /watchers print under what was typed, without a new call", async () => {
    const { stub, app, send } = await start(plain);
    const calls = stub.calls.length;
    await send("/help");
    await send("/connectors");
    await send("/watchers");
    const frame = app.frame();
    expect(frame).toContain("✻ Nimbus");
    expect(frame).toContain("> /help");
    expect(frame).toContain("Esc          stop the answer");
    expect(frame).toContain("● github  ok");
    expect(frame).toContain("ci red  never fired");
    expect(stub.calls).toHaveLength(calls);
  });

  test("an unknown command says so and reaches no model", async () => {
    const { stub, app, send } = await start(plain);
    await send("/nope");
    expect(app.frame()).toContain("Unknown command /nope. Type / to see them.");
    expect(stub.calls.map((c) => c.method)).not.toContain("engine.askStream");
  });

  test("the live area stays below the terminal with the menu open, at every height", async () => {
    for (let rows = 20; rows <= 40; rows++) {
      const { app, stub, send } = await start(plain, { results: RESULTS }, { columns: 80, rows });
      await send("question");
      stub.emit("engine.streamToken", { streamId: "s-test", text: "line\n".repeat(200) });
      app.type("/");
      await flush();
      const frame = app.frame();
      const live = frame.slice(frame.lastIndexOf("> question")).split("\n").slice(1);
      expect(live.length).toBeLessThan(rows);
      expect(frame).toContain("❯ /help");
      app.unmount();
    }
  });
});

describe("/standup", () => {
  test("asks for 24 hours and shows the brief like an answer", async () => {
    const { stub, app, clock, send } = await start(plain);
    await send("/standup");
    expect(app.frame()).toContain("Thinking…");
    expect(stub.calls.at(-1)).toEqual({
      method: "agents.standup",
      params: { sinceMs: 86_400_000, perSection: 10 },
    });
    stub.emit("standup.briefReady", { sessionId: "other", brief: "someone else's" });
    clock.advance(3_000);
    stub.emit("standup.briefReady", BRIEF);
    await flush();
    const frame = app.frame();
    expect(frame).toContain("● Standup");
    expect(frame).toContain("• merged #2685");
    expect(frame).toContain("3s");
    expect(frame).not.toContain("someone else's");
    expect(frame).not.toContain("Thinking…");
  });

  test("a brief that arrives before the reply is not lost", async () => {
    const { app, send } = await start((o) => new EarlyBriefStub(o));
    await send("/standup");
    expect(app.frame()).toContain("merged #2685");
    expect(app.frame()).not.toContain("someone else's");
  });

  test("an agent error and a refused request are shown, and the connection is left alone", async () => {
    const { stub, app, send } = await start(plain);
    await send("/standup");
    stub.emit("standup.briefError", { sessionId: "standup-1", error: "index busy" });
    await flush();
    expect(app.frame()).toContain("❌ index busy");
    const refusal = "ERR_STANDUP_IDENTITY_UNRESOLVED: could not resolve who you are";
    const refused = await start(plain, {
      results: BASE_RESULTS,
      errors: { "agents.standup": new Error(refusal) },
    });
    await refused.send("/standup");
    expect(refused.app.frame()).toContain(`❌ ${refusal}`);
    expect(refused.app.frame()).not.toContain("Gateway disconnected");

    // What is thrown need not be an Error.
    const odd = await start(plain, { errors: { "agents.standup": "no reason given" } });
    await odd.send("/standup");
    expect(odd.app.frame()).toContain("❌ no reason given");
  });

  test.each([null, {}, { sessionId: 7 }])(
    "a reply without a session id (%p) ends the standup with an error",
    async (reply) => {
      const results = { ...RESULTS, "agents.standup": reply };
      const { app, send } = await start(plain, { results });
      await send("/standup");
      expect(app.frame()).toContain("❌ Malformed agents.standup reply");
      expect(app.frame()).not.toContain("Gateway disconnected");
    },
  );

  test("a brief or an error of the wrong shape ends it too; one that nobody waits for is ignored", async () => {
    const { stub, app, send } = await start(plain);
    stub.emit("standup.briefReady", BRIEF);
    await flush();
    expect(app.frame()).not.toContain("#2685");
    await send("/standup");
    stub.emit("standup.briefReady", { sessionId: "standup-1", brief: 7 });
    await flush();
    expect(app.frame()).toContain("❌ Malformed standup.briefReady payload");
    await send("/standup");
    stub.emit("standup.briefError", null);
    stub.emit("standup.briefError", { sessionId: "standup-1" });
    await flush();
    expect(app.frame()).toContain("❌ Malformed standup.briefError payload");
  });

  test("Ctrl+C stops waiting; the brief that comes later is dropped", async () => {
    const { stub, app, send } = await start((o) => new HeldStandupStub(o));
    await send("/standup");
    app.type("\x03");
    await flush();
    expect(app.frame()).toContain("may still finish the standup");
    stub.replyStandup("standup-1");
    await flush();
    stub.emit("standup.briefReady", BRIEF);
    await flush();
    expect(app.frame()).not.toContain("merged #2685");
    expect(app.exits()).toBe(0);
  });

  test("a stopped standup's brief does not end the next one", async () => {
    const { stub, app, send, clock } = await start((o) => new HeldStandupStub(o));
    await send("/standup");
    app.type("\x03");
    clock.advance(CTRL_C_IGNORE_MS);
    await send("/standup");
    stub.replyStandup("standup-1");
    stub.emit("standup.briefReady", BRIEF);
    await flush();
    expect(app.frame()).not.toContain("merged #2685");
    stub.replyStandup("standup-2");
    stub.emit("standup.briefReady", { sessionId: "standup-2", brief: "second brief" });
    await flush();
    expect(app.frame()).toContain("● second brief");
  });

  test("a standup that ends while a request is open leaves the box on screen", async () => {
    const { stub, app, send } = await start(plain);
    await send("/standup");
    stub.emit("consent.request", { requestId: "r1", prompt: "Merge?", actionType: "a.b" });
    stub.emit("standup.briefReady", BRIEF);
    await flush();
    expect(app.frame()).toContain("merged #2685");
    expect(app.frame()).toContain("Reject  (r)");
  });

  test("/exit during a standup does not wait for it", async () => {
    const { app, send } = await start((o) => new HeldStandupStub(o));
    await send("/standup");
    await send("/exit");
    expect(app.exits()).toBe(1);
  });
});

describe("/clear", () => {
  test("erases the screen once, while the old entries are still the last thing drawn", async () => {
    const seen: string[] = [];
    const stub = new StubIpcClient({ results: RESULTS });
    const app: RenderedApp = renderApp(stub, WIDE, new FakeClock(), () => {
      seen.push(app.frame());
    });
    await flush();
    app.type("/help\r");
    await flush();
    app.type("/clear\r");
    await flush();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("> /help");
    expect(app.frame()).not.toContain("> /help");
  });

  test("the header alone, a new session, and two more questions print once each", async () => {
    const { stub, app, send } = await start(plain);
    const answer = async (text: string): Promise<void> => {
      stub.emit("engine.streamToken", { streamId: "s-test", text });
      stub.emit("engine.streamDone", { streamId: "s-test" });
      await flush();
    };
    await send("first");
    await answer("one");
    await send("/clear");
    expect(app.frame()).toContain("✻ Nimbus");
    expect(app.frame()).not.toContain("first");
    await send("second");
    await answer("two");
    await send("third");
    await answer("three");
    const frame = app.frame();
    for (const part of ["✻ Nimbus", "> second", "● two", "> third", "● three"]) {
      expect(count(frame, part)).toBe(1);
    }
    expect(frame).not.toContain("> first");
    const sessions = stub.calls
      .filter((c) => c.method === "engine.askStream")
      .map((c) => (c.params as { sessionId: string }).sessionId);
    expect(sessions[1]).not.toBe(sessions[0]);
    expect(sessions[2]).toBe(sessions[1]);
  });

  test("a confirmation that fails after /clear prints nothing", async () => {
    const failing = Promise.withResolvers<never>();
    class LateFailure extends StubIpcClient {
      override call<T>(method: string, params?: unknown): Promise<T> {
        return method === "consent.respond" ? failing.promise : super.call<T>(method, params);
      }
    }
    const { stub, app, send } = await start((o) => new LateFailure(o));
    stub.emit("consent.request", { requestId: "r1", prompt: "Merge?", actionType: "a.b" });
    await flush();
    app.type("r");
    await flush();
    await send("/clear");
    failing.reject(new Error("too late"));
    await flush();
    expect(app.frame()).not.toContain("did not confirm");
    expect(app.frame()).not.toContain("too late");
  });

  test.each([
    ["with /clear in between", true],
    ["without it", false],
  ])("a question stopped before its reply, whose model cannot be stopped: %s", async (_, clear) => {
    const asked = Promise.withResolvers<unknown>();
    class LateReply extends StubIpcClient {
      override call<T>(method: string, params?: unknown): Promise<T> {
        return method === "engine.askStream"
          ? (asked.promise as Promise<T>)
          : super.call<T>(method, params);
      }
    }
    const { stub, app, send } = await start((o) => new LateReply(o), {
      results: RESULTS,
      errors: { "engine.cancelStream": new Error("gone") },
    });
    await send("question");
    app.type("\x03");
    await flush();
    if (clear) await send("/clear");
    asked.resolve({ streamId: "s-late" });
    await flush();
    expect(stub.calls.map((c) => c.method)).toContain("engine.cancelStream");
    expect(app.frame().includes("The model could not be stopped")).toBe(!clear);
  });
});

describe("a gateway that goes away", () => {
  test("mid-answer: the text stays, the banner shows, and after reconnecting a stream still arrives", async () => {
    const { stub, app, send } = await start(plain);
    await send("question");
    stub.emit("engine.streamToken", { streamId: "s-test", text: "half an ans" });
    stub.close();
    await flush();
    expect(app.frame()).toContain("● half an ans");
    expect(app.frame()).toContain("Gateway disconnected");
    expect(app.frame()).not.toContain("Answering…");
    await send("/help");
    expect(app.frame()).toContain("Commands");
    // The first backoff step is a real timer.
    const deadline = Date.now() + 5_000;
    while (app.frame().includes("Gateway disconnected") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await flush();
    await send("again");
    stub.emit("engine.streamToken", { streamId: "s-test", text: "back" });
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await flush();
    expect(app.frame()).toContain("● back");
  }, 10_000);

  test("mid-standup: the standup ends with the banner", async () => {
    const { stub, app, send } = await start((o) => new HeldStandupStub(o));
    await send("/standup");
    stub.close();
    await flush();
    expect(app.frame()).toContain("Gateway disconnected");
    expect(app.frame()).not.toContain("Thinking…");
  });

  test("an app that is gone no longer listens for the close", async () => {
    const { stub, app } = await start(plain);
    app.unmount();
    await flush();
    const frame = app.frame();
    stub.close();
    await flush();
    expect(app.frame()).toBe(frame);
  });
});
