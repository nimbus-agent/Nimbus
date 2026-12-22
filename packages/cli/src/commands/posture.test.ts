import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the command builds the fake client.
const { isPostureBriefLike, parsePostureArgs, runPostureCli } = await import("./posture.ts");

afterEach(() => {
  clearFixture();
});

describe("nimbus posture", () => {
  test("arguments become the params, and nothing is sent that was not asked for", () => {
    expect(parsePostureArgs([])).toEqual({ json: false, params: {} });
    expect(parsePostureArgs(["--severity", "high", "aws-prod", "--limit", "5", "--json"])).toEqual({
      json: true,
      params: { target: "aws-prod", minSeverity: "high", limit: 5 },
    });
  });

  test.each([
    [["--nope"], "Unknown flag: --nope"],
    [["a", "b"], "Unexpected argument: b"],
    [["--limit"], "--limit needs a value"],
    [["--severity", "--json"], "--severity needs a value"],
    [["--limit", "0"], "1..100"],
    [["--limit", "5x"], "1..100"],
    [["--severity", "urgent"], "must be one of"],
    [["-h"], "Usage: nimbus posture"],
  ])("%j is refused", (args, message) => {
    expect(() => parsePostureArgs(args)).toThrow(message);
  });

  test("only a posture brief is accepted", () => {
    expect(isPostureBriefLike({ kind: "posture", top: [], gaps: [] })).toBe(true);
    for (const bad of [null, 1, {}, { kind: "security", top: [], gaps: [] }, { kind: "posture" }]) {
      expect(isPostureBriefLike(bad)).toBe(false);
    }
  });

  test("the connection declares itself cli before it asks", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const handlers = new Map<string, (params: unknown) => void>();
    const findings = { kind: "posture" as const, top: [], gaps: [] };
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: async () => {},
        disconnect: async () => {},
        onNotification: (event: string, handler: (params: unknown) => void) => {
          handlers.set(event, handler);
        },
        call: async (method: string, params: unknown) => {
          calls.push({ method, params });
          if (method === "session.declareKind") return { kind: "cli" };
          setTimeout(() => {
            handlers.get("posture.briefReady")?.({ sessionId: "s1", brief: "## B", findings });
          }, 0);
          return { sessionId: "s1" };
        },
      },
    });
    await runPostureCli(["aws-prod", "--json"]);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.posture", params: { target: "aws-prod" } },
    ]);
  });
});
