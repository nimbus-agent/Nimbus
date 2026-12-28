import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetIpcClientForTests, createIpcClient } from "../../src/ipc/client";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

import { invoke } from "@tauri-apps/api/core";

const invokeMock = vi.mocked(invoke);

beforeEach(() => {
  __resetIpcClientForTests();
  invokeMock.mockReset();
});

afterEach(() => {
  __resetIpcClientForTests();
});

describe("WS5-C Plan 4 IPC wrappers", () => {
  it("auditGetSummary forwards to audit.getSummary and returns the object verbatim", async () => {
    invokeMock.mockResolvedValueOnce({
      byOutcome: { approved: 3 },
      byService: { github: 2 },
      total: 3,
    });
    const result = await createIpcClient().auditGetSummary();
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", { method: "audit.getSummary", params: {} });
    expect(result).toEqual({ byOutcome: { approved: 3 }, byService: { github: 2 }, total: 3 });
  });

  it("auditGetSummary throws if Gateway returns non-object", async () => {
    invokeMock.mockResolvedValueOnce("oops");
    await expect(createIpcClient().auditGetSummary()).rejects.toThrow(/expected object/);
  });

  it("auditVerify defaults `full` to false and forwards", async () => {
    invokeMock.mockResolvedValueOnce({ ok: true, verifiedRows: 42, lastVerifiedId: 42 });
    const result = await createIpcClient().auditVerify();
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", {
      method: "audit.verify",
      params: { full: false },
    });
    expect(result).toEqual({ ok: true, verifiedRows: 42, lastVerifiedId: 42 });
  });

  it("auditVerify(true) forwards `full: true`", async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      verifiedRows: 6,
      lastVerifiedId: 6,
      firstBreakAtId: 7,
      reason: "row_hash mismatch",
    });
    await createIpcClient().auditVerify(true);
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", {
      method: "audit.verify",
      params: { full: true },
    });
  });

  it("auditExport puts the pages together", async () => {
    const rows = [
      {
        id: 1,
        actionType: "github.sync",
        hitlStatus: "not_required",
        actionJson: "{}",
        timestamp: 1,
        rowHash: "x",
        prevHash: "0",
      },
    ];
    invokeMock.mockResolvedValueOnce({ rows, nextAfterId: 1 });
    invokeMock.mockResolvedValueOnce({ rows, nextAfterId: null });
    const result = await createIpcClient().auditExport();
    for (const afterId of [0, 1]) {
      expect(invokeMock).toHaveBeenCalledWith("rpc_call", {
        method: "audit.export",
        params: { afterId },
      });
    }
    expect(result).toEqual([...rows, ...rows]);
  });

  it("auditExport throws on anything but a page, and on a page that repeats", async () => {
    invokeMock.mockResolvedValueOnce([]);
    await expect(createIpcClient().auditExport()).rejects.toThrow(/expected a page/);
    invokeMock.mockResolvedValueOnce({ rows: [], nextAfterId: 0 });
    await expect(createIpcClient().auditExport()).rejects.toThrow(/does not go on/);
  });

  it("diagGetVersion returns the object verbatim", async () => {
    invokeMock.mockResolvedValueOnce({ version: "0.1.0" });
    const result = await createIpcClient().diagGetVersion();
    expect(invokeMock).toHaveBeenCalledWith("rpc_call", { method: "diag.getVersion", params: {} });
    expect(result).toEqual({ version: "0.1.0" });
  });
});
