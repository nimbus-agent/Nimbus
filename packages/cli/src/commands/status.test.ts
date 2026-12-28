import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import type { IPCClient } from "../ipc-client/index.ts";
import { runStatus, runStatusImpl } from "./testing/status.test-helpers.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("runStatusImpl", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints the basic gateway summary on success", async () => {
    const ipc = createMockIpcClient([{ version: "1.2.3", uptime: 60_000 }]);
    await runStatusImpl(
      ipc.client,
      { pid: 12345, socketPath: FAKE_SOCKET_PATH },
      { wantDrift: false, verbose: false },
    );
    expect(ipc.calls[0]).toEqual({ method: "gateway.ping", params: {} });
    expect(out.stdout).toContain("Gateway: running (pid 12345)");
    expect(out.stdout).toContain("Version: 1.2.3");
    expect(out.stdout).toContain("Uptime:  60s");
    expect(out.stdout).toContain(`Socket:  ${FAKE_SOCKET_PATH}`);
  });

  it("says an open honeytoken alert before everything else (I69)", async () => {
    const client = {
      call: async (method: string) =>
        method === "honeytoken.status"
          ? { detection: "on", planted: 1, openAlerts: 1 }
          : { version: "1.2.3", uptime: 60_000 },
    } as unknown as IPCClient;
    await runStatusImpl(
      client,
      { pid: 1, socketPath: FAKE_SOCKET_PATH },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout.split("\n")[0]).toStartWith(
      "HONEYTOKEN ALERT: a planted credential was used",
    );
  });

  it("prints agent limits when present", async () => {
    const ipc = createMockIpcClient([
      {
        version: "1.0",
        uptime: 1000,
        agentLimits: { maxAgentDepth: 3, maxToolCallsPerSession: 20 },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).toContain("Agent limits: depth=3");
    expect(out.stdout).toContain("tool-calls/session=20");
  });

  it("prints embedding backfill progress when total > 0", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0, embeddingBackfill: { done: 10, total: 100 } },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).toContain("Embedding backfill: 10 / 100");
  });

  it("passes includeDrift:true when wantDrift is set and prints drift hints", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0, drift: { lines: ["repo-a: 1 file extra"] } },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: true, verbose: false },
    );
    expect(ipc.calls[0]).toEqual({
      method: "gateway.ping",
      params: { includeDrift: true },
    });
    expect(out.stdout).toContain("Drift hints");
    expect(out.stdout).toContain("repo-a: 1 file extra");
  });

  it("issues a diag.snapshot call when verbose is set and prints health rows", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      {
        connectorHealth: [{ connectorId: "github", state: "healthy" }],
        index: { totalItems: 5, queryLatencyP95Ms: 12 },
      },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: true },
    );
    expect(ipc.calls).toHaveLength(3); // ping, snapshot, folder status
    expect(ipc.calls[1]).toEqual({ method: "diag.snapshot", params: {} });
    expect(out.stdout).toContain("Connector health");
    expect(out.stdout).toContain("github");
    expect(out.stdout).toContain("Index: total items=5");
  });

  it("prints a log line when state.logPath is non-empty", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0 }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s", logPath: "/var/log/nimbus.log" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).toContain("Log:     /var/log/nimbus.log");
  });

  it("prints the IPC-failed message when call() throws", async () => {
    const ipc = createMockIpcClient([new Error("ECONNREFUSED")]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).toContain("Gateway: state exists but IPC failed");
    expect(out.stdout).toContain("ECONNREFUSED");
  });

  // ── embeddingBackfill edge cases ──────────────────────────────────────────

  it("does not print backfill when embeddingBackfill is null", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0, embeddingBackfill: null }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).not.toContain("Embedding backfill");
  });

  it("does not print backfill when embeddingBackfill.total === 0", async () => {
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0, embeddingBackfill: { done: 0, total: 0 } },
    ]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).not.toContain("Embedding backfill");
  });

  // ── logPath edge cases ────────────────────────────────────────────────────

  it("does not print a Log line when state.logPath is an empty string", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0 }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s", logPath: "" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).not.toContain("Log:");
  });

  // ── catch branch: non-Error thrown ───────────────────────────────────────

  it("prints the IPC-failed message using String() when a non-Error is thrown", async () => {
    // Craft a client whose call() throws a plain string (not an Error instance)
    const throwingClient = {
      call: async (): Promise<never> => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw "plain string error";
      },
      connect: async (): Promise<void> => {},
      disconnect: async (): Promise<void> => {},
      onNotification: (): void => {},
    };
    // Cast through unknown to satisfy the IPCClient type without any
    const ipcClient = throwingClient as unknown as Parameters<typeof runStatusImpl>[0];
    await runStatusImpl(
      ipcClient,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).toContain("Gateway: state exists but IPC failed");
    expect(out.stdout).toContain("plain string error");
  });

  // ── drift: wantDrift=true but drift field absent ──────────────────────────

  it("does not print drift hints when wantDrift is true but ping has no drift field", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0 }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: true, verbose: false },
    );
    expect(out.stdout).not.toContain("Drift hints");
  });

  it("does not print drift hints when drift.lines is not an array", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0, drift: { lines: "not-array" } }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: true, verbose: false },
    );
    expect(out.stdout).not.toContain("Drift hints");
  });

  it("does not print agent limits when agentLimits is undefined", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 500 }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).not.toContain("Agent limits:");
  });

  it("does not print agent limits when agentLimits is null", async () => {
    const ipc = createMockIpcClient([{ version: "1.0", uptime: 0, agentLimits: null }]);
    await runStatusImpl(
      ipc.client,
      { pid: 1, socketPath: "/s" },
      { wantDrift: false, verbose: false },
    );
    expect(out.stdout).not.toContain("Agent limits:");
  });
});

describe("runStatus (dispatcher)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints '(no state file)' when no gateway is running", async () => {
    setFixture({});
    await runStatus([]);
    expect(out.stdout).toContain("Gateway: not running (no state file)");
  });

  it("routes through the IPC client when gateway is running", async () => {
    const ipc = createMockIpcClient([{ version: "9.9", uptime: 1000 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 42 },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runStatus([]);
    expect(ipc.calls[0]?.method).toBe("gateway.ping");
    expect(out.stdout).toContain("Version: 9.9");
  });

  it("passes --drift flag through to the impl", async () => {
    const ipc = createMockIpcClient([
      { version: "2.0", uptime: 2000, drift: { lines: ["hint-a"] } },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 7 },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runStatus(["--drift"]);
    expect(ipc.calls[0]).toEqual({ method: "gateway.ping", params: { includeDrift: true } });
    expect(out.stdout).toContain("Drift hints");
    expect(out.stdout).toContain("hint-a");
  });

  it("passes --verbose flag through to the impl and calls diag.snapshot", async () => {
    const ipc = createMockIpcClient([
      { version: "2.0", uptime: 2000 },
      { connectorHealth: [{ connectorId: "slack", state: "healthy" }], index: null },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 7 },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runStatus(["--verbose"]);
    expect(ipc.calls).toHaveLength(3); // ping, snapshot, folder status
    expect(ipc.calls[1]?.method).toBe("diag.snapshot");
    expect(out.stdout).toContain("Connector health");
    expect(out.stdout).toContain("slack");
  });
});

describe("runStatusImpl — folders that add nothing", () => {
  it("names the folder", async () => {
    const out = captureOutput();
    const ipc = createMockIpcClient([
      { version: "1.0", uptime: 0 },
      null,
      { roots: [{ path: "/notes", state: "nothing", codeIndex: false, fromConfig: true }] },
    ]);
    try {
      await runStatusImpl(
        ipc.client,
        { pid: 1, socketPath: "/s" },
        { wantDrift: false, verbose: false },
      );
    } finally {
      out.restore();
    }
    expect(ipc.calls.at(-1)?.method).toBe("filesystem.rootsStatus");
    expect(out.stdout).toContain("Folder adds nothing to the index: /notes.");
  });
});
