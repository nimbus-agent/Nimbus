import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the brief helpers build the fake client.
const { fetchSecurityBrief } = await import("./security-brief.ts");
const { runDepsUpdateCli } = await import("./deps-update.ts");

/**
 * `agents.security` and `agents.depsUpdate` serve only a connection that declared `cli` or `ui`; a
 * connection that never declares is `unknown` and refused. So each command's brief connection must
 * send `session.declareKind { kind: "cli" }` before its `agents.*` call.
 */
function recordingGateway(
  calls: { method: string; params: unknown }[],
  agentName: string,
  findings: unknown,
) {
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
        handlers.get(`${agentName}.briefReady`)?.({ sessionId: "s1", brief: "## Brief", findings });
      }, 0);
      return { sessionId: "s1" };
    },
  };
}

describe("owner-only agent briefs declare their connection cli first", () => {
  afterEach(() => {
    clearFixture();
  });

  test("nimbus security: session.declareKind cli, then agents.security", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const findings = { kind: "security" as const, top: [], gaps: [] };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: recordingGateway(calls, "security", findings),
    });
    const result = await fetchSecurityBrief({ target: "checkout" });
    expect(result.findings).toStrictEqual(findings);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.security", params: { target: "checkout" } },
    ]);
  });

  test("nimbus deps update: session.declareKind cli, then agents.depsUpdate", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const findings = { kind: "deps_update" as const, prs: [], gaps: [] };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: recordingGateway(calls, "depsUpdate", findings),
    });
    await runDepsUpdateCli(["--json"]);
    expect(calls.map((c) => c.method)).toStrictEqual(["session.declareKind", "agents.depsUpdate"]);
    expect(calls[0]?.params).toStrictEqual({ kind: "cli" });
  });
});
