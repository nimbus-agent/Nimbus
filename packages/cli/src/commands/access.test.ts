import { afterEach, describe, expect, test } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";

// Imported after the cli-mocks module mock is installed, so the command builds the fake client.
const { isAccessReviewBriefLike, parseAccessArgs, runAccessCli } = await import("./access.ts");

afterEach(() => {
  clearFixture();
});

describe("nimbus access unused", () => {
  test("an optional policy or principal, with or without --json", () => {
    expect(parseAccessArgs(["unused"])).toEqual({ target: undefined, json: false });
    expect(parseAccessArgs(["unused", "--json", "app"])).toEqual({ target: "app", json: true });
  });

  test("a name that starts with a hyphen, after --", () => {
    const parsed = { target: "-deploy", json: true };
    expect(parseAccessArgs(["unused", "--json", "--", "-deploy"])).toEqual(parsed);
    expect(parseAccessArgs(["unused", "--", "--json"])).toEqual({ target: "--json", json: false });
    expect(parseAccessArgs(["unused", "--"])).toEqual({ target: undefined, json: false });
  });

  test.each([
    [["unused", "-deploy"], "Unknown flag: -deploy"],
    [["unused", "a", "--", "b"], "Unexpected argument: b"],
    [["unused", "--", ""], "Usage: nimbus access unused"],
    [[], "Usage: nimbus access unused"],
    [["draft"], "Usage: nimbus access unused"],
    [["unused", ""], "Usage: nimbus access unused"],
    [["unused", "-h"], "Usage: nimbus access unused"],
    [["unused", "a", "b"], "Unexpected argument: b"],
    [["unused", "--nope"], "Unknown flag: --nope"],
  ])("%j is refused", (args, message) => {
    expect(() => parseAccessArgs(args)).toThrow(message);
  });

  test("only an access-review brief is accepted", () => {
    const good = { kind: "access_review", policies: { rows: [], total: 0 }, gaps: [] };
    expect(isAccessReviewBriefLike(good)).toBe(true);
    for (const bad of [null, 1, {}, { ...good, kind: "security" }, { ...good, policies: null }]) {
      expect(isAccessReviewBriefLike(bad)).toBe(false);
    }
  });

  test("the connection declares itself cli before it asks", async () => {
    const calls: { method: string; params: unknown }[] = [];
    const handlers = new Map<string, (params: unknown) => void>();
    const findings = { kind: "access_review" as const, policies: { rows: [], total: 0 }, gaps: [] };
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
            handlers.get("accessReview.briefReady")?.({ sessionId: "s1", brief: "## B", findings });
          }, 0);
          return { sessionId: "s1" };
        },
      },
    });
    await runAccessCli(["unused", "deploy", "--json"]);
    expect(calls).toStrictEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "agents.accessReview", params: { target: "deploy" } },
    ]);
  });
});
