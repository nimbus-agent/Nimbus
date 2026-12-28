import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import { __resetIpcClientForTests, createIpcClient } from "../../src/ipc/client";

beforeEach(() => {
  __resetIpcClientForTests();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
});

describe("raw call and consent answer", () => {
  it("sends null params when the caller gives none", async () => {
    await createIpcClient().call("diag.snapshot");
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", { method: "diag.snapshot", params: null });
  });

  it("sends the typed confirmation with the answer, even when it is empty", async () => {
    await createIpcClient().consentRespond("req-1", true, "delete prod");
    await createIpcClient().consentRespond("req-2", false, "");
    const answers = invokeMock.mock.calls.filter(([cmd]) => cmd === "rpc_call");
    expect(answers.map(([, args]) => args)).toEqual([
      {
        method: "consent.respond",
        params: {
          requestId: "req-1",
          approved: true,
          answerSource: "human",
          typed: "delete prod",
        },
      },
      {
        method: "consent.respond",
        params: { requestId: "req-2", approved: false, answerSource: "human", typed: "" },
      },
    ]);
  });
});
