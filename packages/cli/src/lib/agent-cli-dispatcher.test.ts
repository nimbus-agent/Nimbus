import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { GatewayNotRunningError } from "./gateway-not-running.ts";
import {
  agentBriefClientOrExit,
  isAnyBrief,
  runAgentCli,
} from "./testing/agent-cli-dispatcher.test-helpers.ts";

// `runAgentCli` now throws `CliExit` on failure instead of calling `process.exit`, so the
// stream capture no longer needs to trap it.
const { stderrChunks, install, restore } = createStreamCapture();

afterAll(() => {
  restore();
});

describe("runAgentCli", () => {
  beforeEach(() => {
    stderrChunks.length = 0;
    install();
  });
  afterEach(() => {
    clearFixture();
    restore();
  });

  it("exits 1 when the gateway is not running", async () => {
    setFixture({});
    await expect(
      runAgentCli({
        agentName: "x",
        callParams: {},
        guard: isAnyBrief,
        json: false,
      }),
    ).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(stderrChunks.join("")).toContain("Gateway is not running");
  });

  it("exits 2 and stringifies a NON-Error rejection from the IPC call", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {},
        disconnect: async () => {},
        // Throw a bare string (not an Error) → exercises the `String(err)` arm.
        call: async () => {
          throw "plain string failure";
        },
        onNotification: () => {},
      },
    });
    await expect(
      runAgentCli({
        agentName: "x",
        callParams: {},
        guard: isAnyBrief,
        json: false,
      }),
    ).rejects.toMatchObject({ name: "CliExit", code: 2 });
    expect(stderrChunks.join("")).toContain("plain string failure");
  });

  it("exits 2 and still disconnects when connect() fails inside the boundary", async () => {
    let disconnected = false;
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        // connect() now runs inside the try/finally, so a setup failure must
        // hit the stderr + exit(2) path AND the finally disconnect.
        connect: async () => {
          throw new Error("stale socket");
        },
        disconnect: async () => {
          disconnected = true;
        },
        call: async () => undefined,
        onNotification: () => {},
      },
    });
    await expect(
      runAgentCli({
        agentName: "x",
        callParams: {},
        guard: isAnyBrief,
        json: false,
      }),
    ).rejects.toMatchObject({ name: "CliExit", code: 2 });
    expect(stderrChunks.join("")).toContain("stale socket");
    expect(disconnected).toBe(true);
  });

  it("exits 1 when nothing listens on the socket a dead gateway left", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {
          throw new GatewayNotRunningError({ noListenerOn: FAKE_SOCKET_PATH });
        },
        disconnect: async () => {},
        call: async () => undefined,
        onNotification: () => {},
      },
    });
    await expect(
      runAgentCli({ agentName: "x", callParams: {}, guard: isAnyBrief, json: false }),
    ).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(stderrChunks.join("")).toContain(FAKE_SOCKET_PATH);
  });

  it("a rejecting disconnect() in the finally does not replace the pending CliExit(2)", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {},
        // The cleanup now RUNS on the failure path (process.exit used to skip it), so a throw
        // here would otherwise win over the CliExit and surface as a printed error + exit 1.
        disconnect: async () => {
          throw new Error("socket already torn down");
        },
        call: async () => {
          throw new Error("rpc failed");
        },
        onNotification: () => {},
      },
    });
    await expect(
      runAgentCli({
        agentName: "x",
        callParams: {},
        guard: isAnyBrief,
        json: false,
      }),
    ).rejects.toMatchObject({ name: "CliExit", code: 2 });
    const stderr = stderrChunks.join("");
    expect(stderr).toContain("rpc failed");
    expect(stderr).not.toContain("socket already torn down");
  });

  it("an empty_index gap exits 1 with the hint only — the catch does not re-label it", async () => {
    const handlers = new Map<string, (params: unknown) => void>();
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {},
        disconnect: async () => {},
        call: async () => {
          setTimeout(() => {
            handlers.get("x.briefReady")?.({
              sessionId: "s",
              brief: "brief text",
              findings: { gaps: [{ category: "empty_index" }] },
            });
          }, 0);
          return { sessionId: "s" };
        },
        onNotification: (event: string, handler: (params: unknown) => void) => {
          handlers.set(event, handler);
        },
      },
    });
    await expect(
      runAgentCli({
        agentName: "x",
        callParams: {},
        guard: isAnyBrief,
        json: false,
      }),
    ).rejects.toMatchObject({
      name: "CliExit",
      code: 1,
    });
    const stderr = stderrChunks.join("");
    expect(stderr).toContain("No data indexed yet");
    expect(stderr).not.toContain("exit 1");
    expect(stderr).not.toContain("process.exit");
  });
});

describe("agentBriefClientOrExit", () => {
  beforeEach(() => {
    stderrChunks.length = 0;
    install();
  });
  afterEach(() => {
    clearFixture();
    restore();
  });

  it("builds — but never connects — a client for the running gateway's socket", async () => {
    let connects = 0;
    const constructed: RecordedClientConstruction[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clientConstructions: constructed,
      ipcClient: {
        connect: async () => {
          connects += 1;
        },
        disconnect: async () => {},
        call: async () => undefined,
      },
    });

    const { demo } = await agentBriefClientOrExit();

    expect(constructed.map((c) => c.socketPath)).toEqual([FAKE_SOCKET_PATH]);
    // The caller connects INSIDE its own try, so a stale socket reaches its exit-2 path.
    expect(connects).toBe(0);
    expect(demo).toBe(false);
    expect(stderrChunks.join("")).toBe("");
  });

  it("exits 1 with the not-running message and builds no client when no gateway is running", async () => {
    const constructed: RecordedClientConstruction[] = [];
    setFixture({ clientConstructions: constructed });
    await expect(agentBriefClientOrExit()).rejects.toMatchObject({ name: "CliExit", code: 1 });
    expect(stderrChunks.join("")).toContain("Gateway is not running");
    expect(constructed).toEqual([]);
  });
});
