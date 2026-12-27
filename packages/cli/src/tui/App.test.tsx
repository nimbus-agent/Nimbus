import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { render } from "ink-testing-library";

import { App } from "./App.tsx";
import { IpcContext } from "./ipc-context.ts";
import { StubIpcClient } from "./test-helpers/stub-client.ts";
import { ipcContextFor, makeHistoryPath } from "./testing/context.ts";

function setupStub(): StubIpcClient {
  return new StubIpcClient({
    results: {
      "connector.listStatus": [],
      "watcher.list": [],
      "engine.askStream": { streamId: "s-test" },
      "engine.cancelStream": { ok: true },
      "consent.respond": { ok: true },
    },
  });
}

function renderApp(stub: StubIpcClient): {
  readonly stdin: ReturnType<typeof render>["stdin"];
  readonly lastFrame: ReturnType<typeof render>["lastFrame"];
  readonly teardown: () => void;
} {
  const history = makeHistoryPath("nimbus-tui-app-");
  const ink = render(
    <IpcContext.Provider value={ipcContextFor(stub)}>
      <App historyPath={history.path} onExit={() => undefined} />
    </IpcContext.Provider>,
  );
  return {
    stdin: ink.stdin,
    lastFrame: ink.lastFrame,
    teardown: () => {
      ink.unmount();
      history.cleanup();
    },
  };
}

/**
 * Let pending promise continuations and React's passive effects run. React schedules effects with
 * `setImmediate`, so draining a fixed number of those rounds is enough, and never waits on the
 * clock: the fixed 20/60 ms sleeps this replaced were slower AND, on a loaded machine, too short —
 * the 'a'/'r' consent tests failed when a render outlasted them.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

let origIsTty: PropertyDescriptor | undefined;
let origColumns: PropertyDescriptor | undefined;
let origRows: PropertyDescriptor | undefined;

beforeEach(() => {
  origIsTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  origColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  origRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  Object.defineProperty(process.stdout, "columns", { value: 120, configurable: true });
  Object.defineProperty(process.stdout, "rows", { value: 40, configurable: true });
});

afterEach(() => {
  // A piped stdout (every CI run) has no OWN `isTTY`/`columns`/`rows`: restoring "as it was" means
  // deleting the pin, or it stays behind as a non-writable 120x40 for every later file in the run.
  for (const [key, original] of [
    ["isTTY", origIsTty],
    ["columns", origColumns],
    ["rows", origRows],
  ] as const) {
    if (original === undefined) {
      Reflect.deleteProperty(process.stdout, key);
    } else {
      Object.defineProperty(process.stdout, key, original);
    }
  }
});

describe("App state machine", () => {
  test("idle → streaming on submit", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("hello");
    stdin.write("\r");
    await settle();
    expect(stub.calls.some((c) => c.method === "engine.askStream")).toBe(true);
    expect(lastFrame() ?? "").toContain("hello");
    teardown();
  });

  test("streaming → idle on engine.streamDone", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("hi");
    stdin.write("\r");
    await settle();
    stub.emit("engine.streamToken", { streamId: "s-test", text: "response" });
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("response");
    expect(frame).toContain("nimbus>");
    teardown();
  });

  test("engine.streamError appends an error line and returns to idle", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("oops");
    stdin.write("\r");
    await settle();
    stub.emit("engine.streamError", { streamId: "s-test", error: "downstream failed" });
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("downstream failed");
    expect(frame).toContain("❌");
    teardown();
  });

  test("BUG-004: renders the keybind footer in idle mode", async () => {
    const stub = setupStub();
    const { lastFrame, teardown } = renderApp(stub);
    await settle();
    expect(lastFrame() ?? "").toContain("Ctrl+C twice to exit");
    teardown();
  });

  test("BUG-004: right pane is enclosed in a single-line box border", async () => {
    const stub = setupStub();
    const { lastFrame, teardown } = renderApp(stub);
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("│");
    teardown();
  });

  test("BUG-005: every engine.askStream call carries a sessionId, and consecutive submits share it", async () => {
    const stub = setupStub();
    const { stdin, teardown } = renderApp(stub);
    await settle();

    stdin.write("first prompt");
    stdin.write("\r");
    await settle();
    stub.emit("engine.streamDone", { streamId: "s-test" });
    await settle();

    stdin.write("second prompt");
    stdin.write("\r");
    await settle();

    const askCalls = stub.calls.filter((c) => c.method === "engine.askStream");
    expect(askCalls).toHaveLength(2);
    const firstParams = askCalls[0]?.params as { input: string; sessionId?: string };
    const secondParams = askCalls[1]?.params as { input: string; sessionId?: string };
    expect(typeof firstParams.sessionId).toBe("string");
    expect(firstParams.sessionId?.length).toBeGreaterThan(0);
    expect(secondParams.sessionId).toBe(firstParams.sessionId);
    teardown();
  });

  test("disconnect banner appears when an IPC call throws ECONNRESET", async () => {
    const stub = new StubIpcClient({
      errors: { "engine.askStream": new Error("ECONNRESET") },
      results: { "connector.listStatus": [], "watcher.list": [] },
    });
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("hi");
    stdin.write("\r");
    await settle();
    expect(lastFrame() ?? "").toContain("Gateway disconnected");
    teardown();
  });

  test("Ctrl+C in idle shows the press-again cancel hint", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("\x03");
    await settle();
    expect(lastFrame() ?? "").toContain("Press again within 2s to exit");
    teardown();
  });

  test("Ctrl+C during streaming stops the model and says 'canceled by user'", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("running");
    stdin.write("\r");
    await settle();
    stdin.write("\x03");
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("canceled by user");
    expect(frame).not.toContain("The model could not be stopped");
    expect(stub.calls.map((c) => c.method)).toContain("engine.cancelStream");
    expect(frame).toContain("nimbus>");
    teardown();
  });

  test("double Ctrl+C within window calls onExit", async () => {
    const stub = setupStub();
    let exitCalls = 0;
    const history = makeHistoryPath("nimbus-tui-app-dblc-");
    const ink = render(
      <IpcContext.Provider value={ipcContextFor(stub)}>
        <App
          historyPath={history.path}
          onExit={() => {
            exitCalls++;
          }}
        />
      </IpcContext.Provider>,
    );
    await settle();
    ink.stdin.write("\x03");
    await settle();
    ink.stdin.write("\x03");
    await settle();
    expect(exitCalls).toBe(1);
    ink.unmount();
    history.cleanup();
  });

  test("renders the right pane with three panes (connector, watcher, subtask)", async () => {
    const stub = setupStub();
    const { lastFrame, teardown } = renderApp(stub);
    await settle();
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Connectors");
    expect(frame).toContain("Watchers");
    expect(frame).toContain("Sub-Tasks");
    teardown();
  });

  test("malformed engine.streamToken payload is ignored (type-guard returns false)", async () => {
    const stub = setupStub();
    const { stdin, lastFrame, teardown } = renderApp(stub);
    await settle();
    stdin.write("hello");
    stdin.write("\r");
    await settle();
    stub.emit("engine.streamToken", null);
    stub.emit("engine.streamToken", { streamId: 42 });
    stub.emit("engine.streamDone", null);
    stub.emit("engine.streamError", "not-an-object");
    await settle();
    stub.emit("engine.streamToken", { streamId: "s-test", text: "real" });
    await settle();
    expect(lastFrame() ?? "").toContain("real");
    teardown();
  });
});
