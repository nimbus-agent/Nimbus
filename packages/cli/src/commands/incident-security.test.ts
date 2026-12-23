import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the command builds the fake client.
const { isSecurityIncidentBriefLike, parseIncidentSecurityArgs } = await import(
  "./incident-security.ts"
);
const { runIncidentCommand } = await import("./incident.ts");

afterEach(() => {
  clearFixture();
});

const GOOD = { kind: "security_incident", incident: { ref: "pagerduty:P1" }, gaps: [] };

describe("nimbus incident security", () => {
  test("one id, an optional --since and --json", () => {
    expect(parseIncidentSecurityArgs(["P1"])).toEqual({ json: false, params: { id: "P1" } });
    expect(parseIncidentSecurityArgs(["--since", "7d", "#42", "--json"])).toEqual({
      json: true,
      params: { id: "#42", sinceMs: 7 * 86_400_000 },
    });
  });

  test.each([
    [[], "An incident id is required"],
    [[" "], "An incident id is required"],
    [["a", "b"], "Unexpected argument: b"],
    [["a", "--nope"], "Unknown flag: --nope"],
    [["a", "--since"], "--since needs a value"],
    [["a", "--since", "soon"], "Invalid duration"],
  ])("%j is refused", (args, message) => {
    expect(() => parseIncidentSecurityArgs(args)).toThrow(message);
  });

  test("only a security incident brief is accepted", () => {
    expect(isSecurityIncidentBriefLike(GOOD)).toBe(true);
    for (const bad of [null, 1, {}, { ...GOOD, kind: "incident" }, { ...GOOD, incident: null }]) {
      expect(isSecurityIncidentBriefLike(bad)).toBe(false);
    }
  });

  test("`nimbus incident security` declares itself cli before it asks", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const handlers = new Map<string, (params: unknown) => void>();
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
            handlers.get("securityIncident.briefReady")?.({
              sessionId: "s1",
              brief: "## B",
              findings: GOOD,
            });
          }, 0);
          return { sessionId: "s1" };
        },
      },
    });
    await runIncidentCommand(["security", "P1", "--json"]);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.securityIncident", params: { id: "P1" } },
    ]);
  });
});
