import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the brief helper builds the fake client.
const { fetchExcellenceBrief, isExcellenceBriefLike } = await import("./excellence.ts");
const { fetchAgentBrief } = await import("../lib/agent-cli-dispatcher.ts");

const FINDINGS = { kind: "excellence" as const, services: [], gaps: [] };

/**
 * A gateway that records every call in order, answers `agents.*` with a session id, then fires the
 * agent's `briefReady` on a later macrotask (as a real reply arrives on a later socket chunk).
 */
function recordingGateway(calls: { method: string; params: unknown }[], agentName: string) {
  const handlers = new Map<string, (params: unknown) => void>();
  return {
    connect: async () => {},
    disconnect: async () => {},
    onNotification: (event: string, handler: (params: unknown) => void) => {
      handlers.set(event, handler);
    },
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "session.declareKind") return { kind: "cli" };
      setTimeout(() => {
        handlers.get(`${agentName}.briefReady`)?.({
          sessionId: "s1",
          brief: "## Excellence",
          findings: FINDINGS,
        });
      }, 0);
      return { sessionId: "s1" };
    },
  };
}

describe("nimbus excellence declares its connection cli", () => {
  afterEach(() => {
    clearFixture();
  });

  test("session.declareKind cli is the first call, before agents.excellence", async () => {
    const calls: { method: string; params: unknown }[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: recordingGateway(calls, "excellence"),
    });
    const result = await fetchExcellenceBrief({ windowDays: 30 });
    expect(result.findings).toStrictEqual(FINDINGS);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.excellence", params: { windowDays: 30 } },
    ]);
  });

  test("a failed declare still runs the brief (best-effort; the gateway then withholds the lane)", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const gw = recordingGateway(calls, "excellence");
    const inner = gw.call;
    gw.call = async (method: string, params: unknown) => {
      if (method === "session.declareKind") {
        calls.push({ method, params });
        throw new Error("Method not found");
      }
      return inner(method, params);
    };
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: gw });
    const result = await fetchExcellenceBrief({ windowDays: 7, service: "checkout" });
    expect(result.findings).toStrictEqual(FINDINGS);
    expect(calls.map((c) => c.method)).toStrictEqual(["session.declareKind", "agents.excellence"]);
  });

  test("other agent briefs stay undeclared: no opt-in, no session.declareKind", async () => {
    const calls: { method: string; params: unknown }[] = [];
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: recordingGateway(calls, "excellence"),
    });
    await fetchAgentBrief("excellence", { windowDays: 30 }, isExcellenceBriefLike);
    expect(calls.map((c) => c.method)).toStrictEqual(["agents.excellence"]);
  });
});
