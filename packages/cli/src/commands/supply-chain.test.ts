import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the command builds the fake client.
const { isSupplyChainBriefLike, parseSupplyChainArgs, runSupplyChainCli } = await import(
  "./supply-chain.ts"
);

afterEach(() => {
  clearFixture();
});

describe("nimbus supply-chain", () => {
  test("one target, with or without --json", () => {
    expect(parseSupplyChainArgs(["acme/api"])).toEqual({ target: "acme/api", json: false });
    expect(parseSupplyChainArgs(["--json", "a.tgz"])).toEqual({ target: "a.tgz", json: true });
  });

  test.each([
    [[], "Usage: nimbus supply-chain"],
    [["--json"], "Usage: nimbus supply-chain"],
    [["-h"], "Usage: nimbus supply-chain"],
    [["a", "b"], "Unexpected argument: b"],
    [["a", "--nope"], "Unknown flag: --nope"],
  ])("%j is refused", (args, message) => {
    expect(() => parseSupplyChainArgs(args)).toThrow(message);
  });

  test("only a supply-chain brief is accepted", () => {
    expect(isSupplyChainBriefLike({ kind: "supply_chain", parts: [], gaps: [] })).toBe(true);
    for (const bad of [null, 1, {}, { kind: "security", parts: [], gaps: [] }]) {
      expect(isSupplyChainBriefLike(bad)).toBe(false);
    }
  });

  test("the connection declares itself cli before it asks", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const handlers = new Map<string, (params: unknown) => void>();
    const findings = { kind: "supply_chain" as const, parts: [], gaps: [] };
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
            handlers.get("supplyChain.briefReady")?.({ sessionId: "s1", brief: "## B", findings });
          }, 0);
          return { sessionId: "s1" };
        },
      },
    });
    await runSupplyChainCli(["acme/api", "--json"]);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.supplyChain", params: { target: "acme/api" } },
    ]);
  });
});
