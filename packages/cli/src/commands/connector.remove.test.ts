import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  CLACK_CANCEL,
  clearFixture,
  FAKE_SOCKET_PATH,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runConnector, setupConnectorTests } from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector remove", () => {
  // `connector remove` is irreversible, so it prompts unless --yes. The prompt is only
  // offered on an interactive shell (stdin AND stdout are TTYs, as in src/index.ts), so
  // these tests drive both descriptors and restore them afterwards.
  const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

  function setTty(value: boolean): void {
    Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
    Object.defineProperty(process.stdout, "isTTY", { value, configurable: true });
  }

  type RecordedCall = { method: string; params: unknown };

  /**
   * A fake Gateway that behaves like the real one for a HITL-gated method: `connector.remove`
   * does NOT resolve until the `consent.request` notification it pushes has been answered with
   * `consent.respond`. That mirrors `ipc/consent.ts`, whose `requestConsent` has no timer at all
   * — it settles only on a response or on client disconnect.
   *
   * This is the seam the old stub executors never exercised: a CLI client that registers no
   * `consent.request` handler fails here loudly, instead of silently burning the client's 30s
   * request timeout in production and removing nothing.
   */
  function makeConsentAwareIpc(removeResult: unknown): {
    readonly calls: RecordedCall[];
    readonly ipcClient: {
      call: (method: string, params: unknown) => Promise<unknown>;
      connect: () => void;
      disconnect: () => void;
      onNotification: (event: string, handler: (params: unknown) => void | Promise<void>) => void;
    };
  } {
    const calls: RecordedCall[] = [];
    let consentHandler: ((params: unknown) => void | Promise<void>) | undefined;
    return {
      calls,
      ipcClient: {
        connect: (): void => {},
        disconnect: (): void => {},
        onNotification: (event, handler): void => {
          if (event === "consent.request") {
            consentHandler = handler;
          }
        },
        call: async (method, params): Promise<unknown> => {
          calls.push({ method, params });
          if (method === "consent.respond") {
            return { ok: true };
          }
          if (method !== "connector.remove") {
            throw new Error(`Unexpected IPC call: ${method}`);
          }
          if (consentHandler === undefined) {
            throw new Error(
              "gateway is blocked on consent.request: the CLI registered no consent.request handler",
            );
          }
          await consentHandler({
            requestId: "req-remove-1",
            prompt: 'Approve connector.remove for "github"?',
          });
          return removeResult;
        },
      },
    };
  }

  /** Capture raw `process.stderr.write` (the auto-approve notice bypasses `console.*`). */
  async function withCapturedStderr(fn: () => Promise<void>): Promise<string> {
    let buf = "";
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      buf += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      await fn();
    } finally {
      process.stderr.write = orig;
    }
    return buf;
  }

  beforeEach(() => {
    out.reset();
    setTty(false);
  });
  afterEach(() => {
    clearFixture();
    if (origStdinTty === undefined) {
      delete (process.stdin as unknown as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdin, "isTTY", origStdinTty);
    }
    if (origStdoutTty === undefined) {
      delete (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdout, "isTTY", origStdoutTty);
    }
  });

  it("dispatches connector.remove and prints summary with --yes", async () => {
    const ipc = createMockIpcClient([
      { ok: true, itemsDeleted: 12, vaultKeysRemoved: ["github.pat"] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "github", "--yes"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.remove",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain("Removed index rows: 12");
    expect(out.stdout).toContain("github.pat");
  });

  it("accepts the -y short flag before the service name", async () => {
    const ipc = createMockIpcClient([{ ok: true, itemsDeleted: 1, vaultKeysRemoved: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "-y", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.remove",
      params: { serviceId: "github" },
    });
  });

  it("omits the vault-keys line when none were removed", async () => {
    const ipc = createMockIpcClient([{ ok: true, itemsDeleted: 0, vaultKeysRemoved: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "github", "--yes"]);
    expect(out.stdout).toContain("Removed index rows: 0");
    expect(out.stdout).not.toContain("Cleared vault keys:");
  });

  it("refuses without --yes when there is no TTY to prompt on", async () => {
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await expect(runConnector(["remove", "github"])).rejects.toThrow(
      "Refusing to remove without confirmation in non-TTY mode. Pass --yes to proceed.",
    );
    expect(ipc.calls).toHaveLength(0);
  });

  it("dispatches when the interactive confirmation is accepted", async () => {
    setTty(true);
    const ipc = createMockIpcClient([{ ok: true, itemsDeleted: 3, vaultKeysRemoved: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: true,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.remove",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain("Removed index rows: 3");
  });

  it("aborts without dispatching when the confirmation is declined", async () => {
    setTty(true);
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: false,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "github"]);
    expect(ipc.calls).toHaveLength(0);
    expect(out.stdout).toContain("Cancelled.");
  });

  it("aborts without dispatching when the prompt is cancelled (Ctrl-C)", async () => {
    setTty(true);
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      clackAnswer: CLACK_CANCEL,
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["remove", "github"]);
    expect(ipc.calls).toHaveLength(0);
    expect(out.stdout).toContain("Cancelled.");
  });

  it("answers the Gateway's HITL consent gate so --yes actually removes", async () => {
    const gw = makeConsentAwareIpc({
      ok: true,
      itemsDeleted: 7,
      vaultKeysRemoved: ["github.pat"],
    });
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: gw.ipcClient,
    });
    const stderr = await withCapturedStderr(() => runConnector(["remove", "github", "--yes"]));
    expect(gw.calls).toEqual([
      { method: "connector.remove", params: { serviceId: "github" } },
      {
        method: "consent.respond",
        params: { requestId: "req-remove-1", approved: true, answerSource: "auto" },
      },
    ]);
    expect(stderr).toContain("[--yes] auto-approving HITL request");
    expect(out.stdout).toContain("Removed index rows: 7");
  });

  it("answers the Gateway's consent gate with the interactive decision, prompting once", async () => {
    setTty(true);
    const gw = makeConsentAwareIpc({ ok: true, itemsDeleted: 4, vaultKeysRemoved: [] });
    let promptCount = 0;
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      // Getter, so every `confirm()` the mocked @clack/prompts serves is counted: the
      // Gateway gate must be answered from THIS decision, not by asking the user again.
      get clackAnswer(): boolean {
        promptCount += 1;
        return true;
      },
      ipcClient: gw.ipcClient,
    });
    const stderr = await withCapturedStderr(() => runConnector(["remove", "github"]));
    expect(promptCount).toBe(1);
    expect(gw.calls).toEqual([
      { method: "connector.remove", params: { serviceId: "github" } },
      {
        method: "consent.respond",
        params: { requestId: "req-remove-1", approved: true, answerSource: "auto" },
      },
    ]);
    expect(stderr).toContain("[confirmed] auto-approving HITL request");
    expect(out.stdout).toContain("Removed index rows: 4");
  });

  it("fails loudly when the Gateway gate rejects instead of printing an undefined count", async () => {
    const gw = makeConsentAwareIpc({ status: "rejected", reason: "User declined consent gate." });
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: gw.ipcClient,
    });
    let err: unknown;
    const stderr = await withCapturedStderr(async () => {
      await runConnector(["remove", "github", "--yes"]).catch((e: unknown) => {
        err = e;
      });
    });
    expect(stderr).toContain("auto-approving HITL request");
    expect((err as Error).message).toContain('Gateway rejected the removal of "github"');
    expect((err as Error).message).toContain("User declined consent gate.");
    expect(out.stdout).not.toContain("Removed index rows:");
  });

  it("remove throws when service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["remove"])).rejects.toThrow("Usage: nimbus connector remove");
  });

  it("remove throws when only the --yes flag is given", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["remove", "--yes"])).rejects.toThrow(
      "Usage: nimbus connector remove",
    );
  });
});

describe("runConnector — remaining failure shapes", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("add --mcp with nothing after it is a usage error that never reaches the gateway", async () => {
    const ipc = createMockIpcClient([]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await expect(runConnector(["add", "--mcp"])).rejects.toThrow(
      /^Usage: nimbus connector add --mcp <mcp_id> \[--read/,
    );
    expect(ipc.calls).toEqual([]);
  });

  it("a removal the gateway rejects WITHOUT a reason says so rather than printing a count", async () => {
    const ipc = createMockIpcClient([{ status: "rejected" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await expect(runConnector(["remove", "github", "--yes"])).rejects.toThrow(
      'Gateway rejected the removal of "github": no reason given',
    );
    expect(out.stdout).not.toContain("Removed index rows:");
  });

  it("a non-Error auth failure is rethrown unchanged when it is not a timeout", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: () => {},
        disconnect: () => {},
        call: async (): Promise<never> => {
          throw "socket hang up";
        },
      },
      clackAnswer: true,
    });
    await expect(runConnector(["auth", "onedrive"])).rejects.toBe("socket hang up");
  });

  it("a non-Error auth TIMEOUT still gets the may-still-have-completed guidance", async () => {
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: () => {},
        disconnect: () => {},
        call: async (): Promise<never> => {
          throw "IPC request timed out after 3600000ms: connector.auth";
        },
      },
      clackAnswer: true,
    });
    await expect(runConnector(["auth", "onedrive"])).rejects.toThrow(
      /^IPC request timed out after 3600000ms: connector\.auth\nThe browser sign-in may still have completed/,
    );
  });
});
