import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runConnector, setupConnectorTests } from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector list — relative-time + truncation formatting", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  function row(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      serviceId: "svc",
      status: "ok",
      lastSyncAt: null,
      nextSyncAt: null,
      intervalMs: 60_000,
      itemCount: 0,
      lastError: null,
      consecutiveFailures: 0,
      healthState: "healthy",
      healthRetryAfterMs: null,
      ...overrides,
    };
  }

  it("renders every relTime / fmtNextSync bucket, truncation, and health-retry formatting", async () => {
    const now = Date.now();
    const rows = [
      // relTime buckets: seconds / minutes / hours / days ago
      row({ serviceId: "secs", lastSyncAt: now - 5_000 }),
      row({ serviceId: "mins", lastSyncAt: now - 5 * 60_000 }),
      row({ serviceId: "hours", lastSyncAt: now - 5 * 3_600_000 }),
      row({ serviceId: "days", lastSyncAt: now - 5 * 86_400_000 }),
      // fmtNextSync buckets: due / in-seconds / in-minutes / in-hours / in-days
      row({ serviceId: "due", nextSyncAt: now - 5_000 }),
      row({ serviceId: "innext-s", nextSyncAt: now + 5_000 }),
      row({ serviceId: "innext-m", nextSyncAt: now + 5 * 60_000 }),
      row({ serviceId: "innext-h", nextSyncAt: now + 5 * 3_600_000 }),
      row({ serviceId: "innext-d", nextSyncAt: now + 5 * 86_400_000 }),
      // truncateText: a lastError longer than the 40-char cap; valid + invalid health-retry stamps
      row({
        serviceId: "longerr",
        lastError: "this is a very long connector error message that exceeds the column cap",
        healthState: null,
        healthRetryAfterMs: now + 60_000,
      }),
      row({ serviceId: "nanretry", healthRetryAfterMs: Number.NaN }),
    ];
    const ipc = createMockIpcClient([rows]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        call: ipc.client.call,
        connect: () => {},
        disconnect: () => {},
      },
    });
    await runConnector(["list"]);
    expect(out.stdout).toContain("s ago");
    expect(out.stdout).toContain("m ago");
    expect(out.stdout).toContain("h ago");
    expect(out.stdout).toContain("d ago");
    expect(out.stdout).toContain("due");
    expect(out.stdout).toMatch(/in \d+s/);
    expect(out.stdout).toMatch(/in \d+m/);
    expect(out.stdout).toMatch(/in \d+h/);
    expect(out.stdout).toMatch(/in \d+d/);
    // truncated error ends with an ellipsis (40-char cap)
    expect(out.stdout).toContain("…");
    // valid health-retry stamp renders as ISO; the NaN one falls back to the em dash
    expect(out.stdout).toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("a connector nobody set up is not shown as ok with a next sync", async () => {
    // On a new install all 123 rows read `ok  not_configured  …  52s ago  in 7s`.
    const now = Date.now();
    const ipc = createMockIpcClient([
      [
        row({ serviceId: "github", healthState: "not_configured", nextSyncAt: now + 7_000 }),
        row({ serviceId: "filesystem", lastSyncAt: now - 5_000, nextSyncAt: now + 7_000 }),
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["list"]);
    const line = (id: string): string[] =>
      (out.stdout.split("\n").find((l) => l.startsWith(id)) ?? "").split(/\s{2,}/);
    // SERVICE, STATUS, HEALTH, RETRY, LAST SYNC, NEXT SYNC
    expect(line("github").slice(0, 6)).toEqual(["github", "—", "not_configured", "—", "—", "—"]);
    const fs = line("filesystem");
    expect(fs.slice(0, 3)).toEqual(["filesystem", "ok", "healthy"]);
    expect(fs[4]).toMatch(/s ago$/);
    expect(fs[5]).toMatch(/^in \d+s$/);
  });
});

describe("runConnector — short-flag aliases + flag edges", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("-h short flag prints help (no service)", async () => {
    await runConnector(["auth", "-h"]);
    expect(out.stdout.length).toBeGreaterThan(0);
  });

  it("accepts the -p / -s / -t / -u short-flag aliases", async () => {
    const mock = createMockIpcClient([{ ok: true, serviceId: "github", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "github", "-t", "k", "-p", "9100", "-s", "a,b", "-u", "alice"]);
    const params = mock.calls[0]?.params as Record<string, unknown>;
    expect(params["port"]).toBe(9100);
    expect(params["scopes"]).toEqual(["a", "b"]);
  });

  it("--force is an alias for --full on sync", async () => {
    const mock = createMockIpcClient([{ ok: true }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["sync", "github", "--force"]);
    expect(mock.calls[0]).toEqual({
      method: "connector.sync",
      params: { serviceId: "github", full: true },
    });
    expect(out.stdout).toContain("(full)");
  });

  it("--context is honoured for kubernetes auth", async () => {
    const mock = createMockIpcClient([{ ok: true, serviceId: "kubernetes", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector([
      "auth",
      "kubernetes",
      "--kubeconfig",
      path.join(os.tmpdir(), "kube"),
      "--context",
      "prod",
    ]);
    const params = mock.calls[0]?.params as Record<string, unknown>;
    expect(params["context"]).toBe("prod");
  });
});

describe("runConnector — remaining dispatch + formatter edges", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("a long last-error is cut to the 40-char error column, ending in an ellipsis", async () => {
    // errCap is fixed at 40 in runConnectorList, so truncateText's maxLen <= 1 arm (a bare
    // ellipsis) is NOT reachable through the list — this test pins the ordinary cut instead:
    // 39 characters of the error, then the ellipsis, and never the 40th character.
    const ipc = createMockIpcClient([
      [
        {
          serviceId: "svc",
          status: "ok",
          lastSyncAt: null,
          nextSyncAt: null,
          intervalMs: 60_000,
          itemCount: 0,
          lastError: "x".repeat(200),
          consecutiveFailures: 0,
          healthState: "healthy",
          healthRetryAfterMs: null,
        },
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["list"]);
    expect(out.stdout).toContain(`  ${"x".repeat(39)}…\n`);
    expect(out.stdout).not.toContain("x".repeat(40));
  });

  it("addMcp rejects when the command line is empty", async () => {
    await expect(runConnector(["add", "--mcp", "mcp_x"])).rejects.toThrow(
      /Usage: nimbus connector add --mcp/,
    );
  });

  it("reindex --depth with no following value falls back to metadata_only", async () => {
    const ipc = createMockIpcClient([{ itemsAffected: 0, mode: "metadata_only" }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["reindex", "github", "--depth"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.reindex",
      params: { service: "github", depth: "metadata_only" },
    });
  });

  it("history ignores a non-positive --limit and keeps the default (100)", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["history", "github", "--limit", "0"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.healthHistory",
      params: { serviceId: "github", limit: 100 },
    });
  });

  it("history ignores a non-numeric --limit and keeps the default (100)", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["history", "github", "--limit", "abc"]);
    expect(ipc.calls[0]).toEqual({
      method: "connector.healthHistory",
      params: { serviceId: "github", limit: 100 },
    });
  });

  it("relTime / fmtNextSync render the em-dash for null timestamps", async () => {
    const ipc = createMockIpcClient([
      [
        {
          serviceId: "nulltimes",
          status: "ok",
          lastSyncAt: null,
          nextSyncAt: null,
          intervalMs: 60_000,
          itemCount: 0,
          lastError: null,
          consecutiveFailures: 0,
          healthState: "healthy",
          healthRetryAfterMs: null,
        },
      ],
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["list"]);
    expect(out.stdout).toContain("—");
  });
});

describe("nimbus connector list --json", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  type ConnectorRow = {
    serviceId: string;
    status: string;
    itemCount: number;
    healthState?: string;
    lastError: string | null;
  };

  /** Parses the whole of stdout — proves the table never reached stdout alongside the JSON. */
  function parseStdout(): ConnectorRow[] {
    return JSON.parse(out.stdout) as ConnectorRow[];
  }

  it("emits the connector.listStatus rows as a parseable array", async () => {
    const ipc = createMockIpcClient([
      [
        {
          serviceId: "github",
          status: "ok",
          lastSyncAt: 1_700_000_000_000,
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
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["list", "--json"]);

    expect(ipc.calls[0]).toEqual({ method: "connector.listStatus", params: undefined });
    const rows = parseStdout();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.serviceId).toBe("github");
    expect(rows[0]?.itemCount).toBe(12);
    expect(rows[0]?.healthState).toBe("healthy");
    // No table header / decoration on stdout.
    expect(out.stdout).not.toContain("SERVICE");
  });

  it("emits [] instead of the empty-state hint when no connectors are registered", async () => {
    const ipc = createMockIpcClient([[]]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runConnector(["list", "--json"]);

    expect(parseStdout()).toEqual([]);
    expect(out.stdout).not.toContain("No connectors registered yet");
  });
});
