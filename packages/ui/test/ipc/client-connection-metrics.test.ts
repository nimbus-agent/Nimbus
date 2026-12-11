import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Split from client.coverage.test.ts (file-size cap): the connection-state subscription and the
// index.metrics call, both read by the dashboard.
type InvokeArgs = { method: string; params: unknown };

const { invokeMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: InvokeArgs) => Promise<unknown>>(),
  listenMock:
    vi.fn<(event: string, handler: (e: { payload: unknown }) => void) => Promise<() => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

import { __resetIpcClientForTests, createIpcClient } from "../../src/ipc/client";

beforeEach(() => {
  __resetIpcClientForTests();
  invokeMock.mockReset();
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => {});
});

/** Lets the probe's promise chain settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  __resetIpcClientForTests();
});

describe("onConnectionState", () => {
  it("listens on gateway://connection-state and forwards the bare payload", async () => {
    let registered: ((e: { payload: unknown }) => void) | undefined;
    const unlisten = vi.fn();
    listenMock.mockImplementationOnce(async (_event, handler) => {
      registered = handler;
      return unlisten;
    });
    const handler = vi.fn();

    const stop = await createIpcClient().onConnectionState(handler);

    expect(listenMock).toHaveBeenCalledTimes(1);
    expect(listenMock.mock.calls[0]?.[0]).toBe("gateway://connection-state");
    registered?.({ payload: "connected" });
    expect(handler).toHaveBeenCalledWith("connected");
    stop();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it.each(["connected", "disconnected", "connecting"])(
    "asks the bridge once, so a window that listens late still learns it is %s",
    async (state) => {
      invokeMock.mockResolvedValueOnce(state);
      const handler = vi.fn();
      await createIpcClient().onConnectionState(handler);
      await flush();
      expect(invokeMock).toHaveBeenCalledWith("gateway_connection_state");
      expect(handler.mock.calls).toEqual([[state]]);
    },
  );

  it("returns before the bridge answers, so the caller can stop it at once", async () => {
    let answer: (v: unknown) => void = () => undefined;
    invokeMock.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const handler = vi.fn();
    const stop = await createIpcClient().onConnectionState(handler);
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("gateway_connection_state"));
    stop();
    answer("connected");
    await flush();
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not ask the bridge when an event already came", async () => {
    listenMock.mockImplementationOnce(async (_event, h) => {
      h({ payload: "disconnected" });
      return () => {};
    });
    const handler = vi.fn();
    await createIpcClient().onConnectionState(handler);
    await flush();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(handler.mock.calls).toEqual([["disconnected"]]);
  });

  it("lets an event that arrived first win over the bridge's answer", async () => {
    let registered: ((e: { payload: unknown }) => void) | undefined;
    listenMock.mockImplementationOnce(async (_event, h) => {
      registered = h;
      return () => {};
    });
    invokeMock.mockImplementationOnce(async () => {
      registered?.({ payload: "connected" });
      return "connecting";
    });
    const handler = vi.fn();
    await createIpcClient().onConnectionState(handler);
    await flush();
    expect(handler.mock.calls).toEqual([["connected"]]);
  });

  it("ignores an answer it cannot read or a bridge without the command", async () => {
    invokeMock.mockResolvedValueOnce("sideways");
    const handler = vi.fn();
    await createIpcClient().onConnectionState(handler);
    invokeMock.mockRejectedValueOnce(new Error("unknown command"));
    await createIpcClient().onConnectionState(handler);
    await flush();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("indexMetrics", () => {
  it("calls index.metrics and returns the object verbatim", async () => {
    const metrics = {
      totalItems: 7,
      embeddingCoveragePercent: 50,
      queryLatencyP95Ms: 3,
      indexSizeBytes: 9,
    };
    invokeMock.mockResolvedValueOnce(metrics);
    const res = await createIpcClient().indexMetrics();
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", { method: "index.metrics", params: {} });
    expect(res).toEqual(metrics);
  });

  it.each([
    ["a string", "oops"],
    ["null", null],
    ["an array", [1, 2]],
  ])("rejects %s", async (_label, value) => {
    invokeMock.mockResolvedValueOnce(value);
    await expect(createIpcClient().indexMetrics()).rejects.toThrow(
      "index.metrics: expected object",
    );
  });
});
