import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import { __resetIpcClientForTests, createIpcClient } from "../../src/ipc/client";

const IMPORTED = { credentialsRestored: 2, oauthEntriesFlagged: 0 };

beforeEach(() => {
  __resetIpcClientForTests();
  invokeMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("data.import through the shell (Phase 9 slice 5a, S4-F6)", () => {
  it("passes a well-formed reply through, from data_import_run, never rpc_call", async () => {
    invokeMock.mockResolvedValueOnce(IMPORTED);
    await expect(createIpcClient().dataImport({ token: "t", passphrase: "pw" })).resolves.toBe(
      IMPORTED,
    );
    expect(invokeMock.mock.calls[0]?.[0]).toBe("data_import_run");
  });

  it.each([
    ["credentialsRestored", { ...IMPORTED, credentialsRestored: "2" }],
    ["oauthEntriesFlagged", { credentialsRestored: 2 }],
  ])("rejects a reply with a malformed %s", async (_field, reply) => {
    invokeMock.mockResolvedValueOnce(reply);
    await expect(createIpcClient().dataImport({ token: "t", passphrase: "pw" })).rejects.toThrow(
      "IPC response for data.import has unexpected shape",
    );
  });

  it.each([
    [
      "backup",
      () => createIpcClient().dataExport({ output: "/b", passphrase: "p", includeIndex: false }),
    ],
    ["import", () => createIpcClient().dataImport({ token: "t", passphrase: "pw" })],
    ["deletion", () => createIpcClient().dataDelete({ service: "slack", dryRun: false })],
  ])("a declined approval is said as that, not as a malformed reply: %s", async (what, run) => {
    invokeMock.mockResolvedValue({ status: "rejected", reason: "owner said no" });
    await expect(run()).rejects.toThrow(`The ${what} was not approved: owner said no`);
  });

  it("turns a gateway error into a JsonRpcError, as rpc_call did", async () => {
    invokeMock.mockRejectedValueOnce(JSON.stringify({ code: -32002, message: "bad passphrase" }));
    await expect(
      createIpcClient().dataImport({ token: "t", passphrase: "pw" }),
    ).rejects.toMatchObject({ payload: { code: -32002 } });
  });

  it("picks through data_import_pick: a token and a name, or null when cancelled", async () => {
    invokeMock.mockResolvedValueOnce({ token: "t", name: "nimbus.tar.gz" });
    await expect(createIpcClient().pickImportBundle()).resolves.toEqual({
      token: "t",
      name: "nimbus.tar.gz",
    });
    expect(invokeMock.mock.calls[0]?.[0]).toBe("data_import_pick");
    invokeMock.mockResolvedValueOnce(null);
    await expect(createIpcClient().pickImportBundle()).resolves.toBeNull();
    invokeMock.mockResolvedValueOnce({ token: 1 });
    await expect(createIpcClient().pickImportBundle()).rejects.toThrow(/unexpected shape/);
  });

  it.each([
    ["a passphrase", { token: "t", passphrase: "pw" }],
    ["a recovery seed", { token: "t", recoverySeed: "one two three" }],
  ])("sends the token and only %s", async (_label, args) => {
    invokeMock.mockResolvedValueOnce(IMPORTED);
    await createIpcClient().dataImport(args);
    const sent = invokeMock.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent).toEqual(args);
    expect(Object.keys(sent).sort((a, b) => a.localeCompare(b))).toEqual(
      Object.keys(args).sort((a, b) => a.localeCompare(b)),
    );
  });
});
