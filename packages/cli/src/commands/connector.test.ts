import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runConnector, setupConnectorTests } from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector help / dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints help when no subcommand is given", async () => {
    await runConnector([]);
    expect(out.stdout).toContain("nimbus connector");
    expect(out.stdout).toContain("Usage:");
  });

  it("prints help for 'help'", async () => {
    await runConnector(["help"]);
    expect(out.stdout).toContain("nimbus connector");
  });

  it("prints help for --help", async () => {
    await runConnector(["--help"]);
    expect(out.stdout).toContain("nimbus connector");
  });

  it("help shows the user MCP form of the agent approval (AD5a)", async () => {
    await runConnector(["help"]);
    expect(out.stdout).toContain(
      "nimbus connector writes enable mcp_<id> --door agent [--approve <tool> ...]",
    );
    expect(out.stdout).toContain("user MCP server");
    expect(out.stdout).toContain(
      "nimbus connector writes enable mcp_<id> --door model [--approve <tool> ...]",
    );
  });

  it("throws on unknown subcommand", async () => {
    await expect(runConnector(["bogus"])).rejects.toThrow("Unknown connector subcommand: bogus");
  });

  it("throws gateway-not-running for IPC-bound subcommands", async () => {
    setFixture({});
    await expect(runConnector(["list"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });
});

describe("runConnector list", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls connector.listStatus and renders a table of rows", async () => {
    const ipc = createMockIpcClient([
      [
        {
          serviceId: "github",
          status: "ok",
          lastSyncAt: null,
          nextSyncAt: null,
          intervalMs: 60_000,
          itemCount: 12,
          lastError: null,
          consecutiveFailures: 0,
          healthState: "healthy",
          healthRetryAfterMs: null,
        },
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["list"]);
    expect(ipc.calls[0]).toEqual({ method: "connector.listStatus", params: undefined });
    expect(out.stdout).toContain("SERVICE");
    expect(out.stdout).toContain("github");
    expect(out.stdout).toContain("healthy");
  });

  it("prints empty-state hint when no connectors registered", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["list"]);
    expect(out.stdout).toContain("No connectors registered yet");
    expect(out.stdout).toContain("nimbus connector auth <service>");
  });

  describe("demo root", () => {
    // `getCliPlatformPaths()` reads `NIMBUS_DEMO` for real (it is not mocked), so the env var is
    // the legitimate way to drive it here — `connector.ts` itself branches on `paths.demo`.
    // Nothing is read or written at those paths: the gateway state and IPC client are mocked.
    const saved = {
      demo: process.env["NIMBUS_DEMO"],
      configDir: process.env["NIMBUS_CONFIG_DIR"],
      socket: process.env["NIMBUS_GATEWAY_SOCKET"],
    };
    const restore = (k: string, v: string | undefined): void => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    beforeEach(() => {
      delete process.env["NIMBUS_CONFIG_DIR"];
      delete process.env["NIMBUS_GATEWAY_SOCKET"];
      process.env["NIMBUS_DEMO"] = "1";
    });
    afterEach(() => {
      restore("NIMBUS_DEMO", saved.demo);
      restore("NIMBUS_CONFIG_DIR", saved.configDir);
      restore("NIMBUS_GATEWAY_SOCKET", saved.socket);
    });

    it("an empty list says the demo has no connectors and names no refused command", async () => {
      const ipc = createMockIpcClient([[]]);
      setFixture({
        gatewayState: { socketPath: FAKE_SOCKET_PATH },
        ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
      });
      await runConnector(["list"]);
      expect(out.stdout).toContain("The demo has no connectors");
      expect(out.stdout).toContain("nimbus demo");
      expect(out.stdout).not.toContain("connector auth");
    });
  });
});

describe("runConnector status / pause / resume", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("dispatches status with the serviceId and prints JSON", async () => {
    const row = {
      serviceId: "github",
      status: "ok",
      lastSyncAt: 1700000000000,
      nextSyncAt: null,
      intervalMs: 60_000,
      itemCount: 5,
      lastError: null,
      consecutiveFailures: 0,
    };
    const ipc = createMockIpcClient([row]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["status", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.status",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain('"serviceId": "github"');
  });

  it("status with --stats sets includeStats:true", async () => {
    const ipc = createMockIpcClient([
      {
        serviceId: "github",
        status: "ok",
        lastSyncAt: null,
        nextSyncAt: null,
        intervalMs: 60_000,
        itemCount: 0,
        lastError: null,
        consecutiveFailures: 0,
        telemetry: [],
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["status", "github", "--stats"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.status",
      params: { serviceId: "github", includeStats: true },
    });
  });

  it("status throws when service id is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["status"])).rejects.toThrow(
      "Usage: nimbus connector status <service>",
    );
  });

  it("dispatches pause", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["pause", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.pause",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain("Paused: github");
  });

  it("dispatches resume", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["resume", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.resume",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain("Resumed: github");
  });

  it("pause throws when service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["pause"])).rejects.toThrow(
      "Usage: nimbus connector pause <service>",
    );
  });
});

describe("runConnector history", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("calls connector.healthHistory with default limit (100)", async () => {
    const ipc = createMockIpcClient([
      [
        {
          id: 1,
          connectorId: "github",
          fromState: "healthy",
          toState: "degraded",
          reason: "rate-limited",
          occurredAtMs: 1700000000000,
        },
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["history", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.healthHistory",
      params: { serviceId: "github", limit: 100 },
    });
    expect(out.stdout).toContain('"connectorId": "github"');
    expect(out.stdout).toContain("degraded");
  });

  it("respects --limit", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["history", "github", "--limit", "25"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.healthHistory",
      params: { serviceId: "github", limit: 25 },
    });
  });

  it("history throws when service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["history"])).rejects.toThrow(
      "Usage: nimbus connector history <service>",
    );
  });
});

describe("runConnector sync", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("dispatches sync without --full", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["sync", "github"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.sync",
      params: { serviceId: "github" },
    });
    expect(out.stdout).toContain("Sync requested: github");
  });

  it("dispatches sync --full", async () => {
    const ipc = createMockIpcClient([{ ok: true }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["sync", "github", "--full"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.sync",
      params: { serviceId: "github", full: true },
    });
    expect(out.stdout).toContain("(full)");
  });

  it("sync throws when service is missing", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runConnector(["sync"])).rejects.toThrow("Usage: nimbus connector sync");
  });
});
