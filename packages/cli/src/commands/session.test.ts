import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";

const sessionMod = await import("./session.ts");
const { runSession } = sessionMod;

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runSession", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when gateway is not running", async () => {
    setFixture({});
    await expect(runSession(["list"])).rejects.toThrow(
      /Gateway is not running\. Start with: nimbus start/,
    );
  });

  it("'list' calls session.list and prints sessions JSON", async () => {
    const mock = createMockIpcClient([{ sessions: [{ id: "s1" }] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSession(["list"]);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]).toEqual({ method: "session.list", params: {} });
    expect(out.stdout).toContain('"id": "s1"');
  });

  it("no-subcommand falls through to 'list'", async () => {
    const mock = createMockIpcClient([{ sessions: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSession([]);
    expect(mock.calls[0]?.method).toBe("session.list");
  });

  it("'clear' without sessionId calls session.clear with empty payload", async () => {
    const mock = createMockIpcClient([{ cleared: 0 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSession(["clear"]);
    expect(mock.calls[0]).toEqual({ method: "session.clear", params: {} });
  });

  it("'clear <sessionId>' passes sessionId to session.clear", async () => {
    const mock = createMockIpcClient([{ cleared: 1 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSession(["clear", "abc-123"]);
    expect(mock.calls[0]).toEqual({
      method: "session.clear",
      params: { sessionId: "abc-123" },
    });
  });

  it("'recall' calls session.recall with sessionId/query/topK", async () => {
    const mock = createMockIpcClient([{ chunks: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: mock.client,
    });
    await runSession(["recall", "sess-1", "hello", "world"]);
    expect(mock.calls[0]).toEqual({
      method: "session.recall",
      params: { sessionId: "sess-1", query: "hello world", topK: 8 },
    });
  });

  it("'recall' without sessionId or query throws usage", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runSession(["recall"])).rejects.toThrow(/Usage: nimbus session recall/);
    await expect(runSession(["recall", "sess-1"])).rejects.toThrow(/Usage: nimbus session recall/);
  });

  it("unknown subcommand throws usage", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runSession(["bogus"])).rejects.toThrow(/Usage: nimbus session/);
  });
  it("'title <id> <words>' declares cli first, then sends session.setTitle", async () => {
    const mock = createMockIpcClient([{ kind: "cli" }, { ok: true }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runSession(["title", "s1", "Fix", "login"]);
    expect(mock.calls).toEqual([
      { method: "session.declareKind", params: { kind: "cli" } },
      { method: "session.setTitle", params: { sessionId: "s1", title: "Fix login" } },
    ]);
  });

  it("'title <id>' with no title clears it", async () => {
    const mock = createMockIpcClient([{ kind: "cli" }, { ok: true }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runSession(["title", "s1"]);
    expect(mock.calls[1]).toEqual({
      method: "session.setTitle",
      params: { sessionId: "s1", title: null },
    });
  });

  it("'pin' and 'unpin' send session.setPinned after declaring cli", async () => {
    for (const [sub, pinned] of [
      ["pin", true],
      ["unpin", false],
    ] as const) {
      const mock = createMockIpcClient([{ kind: "cli" }, { ok: true }]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await runSession([sub, "s1"]);
      expect(mock.calls).toEqual([
        { method: "session.declareKind", params: { kind: "cli" } },
        { method: "session.setPinned", params: { sessionId: "s1", pinned } },
      ]);
    }
  });

  it("'title', 'pin' and 'unpin' without a sessionId throw usage and call nothing", async () => {
    for (const sub of ["title", "pin", "unpin"]) {
      const mock = createMockIpcClient([]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await expect(runSession([sub])).rejects.toThrow(new RegExp(`Usage: nimbus session ${sub}`));
      expect(mock.calls).toEqual([]);
    }
  });
});

describe("--json", () => {
  it("lists with it, and never reads it as part of a query", async () => {
    const list = createMockIpcClient([{ sessions: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: list.client });
    await runSession(["--json"]);
    expect(list.calls[0]?.method).toBe("session.list");

    const recall = createMockIpcClient([{ chunks: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: recall.client });
    await runSession(["recall", "s1", "rate", "limit", "--json"]);
    expect(recall.calls[0]?.params).toEqual({ sessionId: "s1", query: "rate limit", topK: 8 });
    clearFixture();
  });
});
