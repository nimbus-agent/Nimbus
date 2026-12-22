import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { runClip } from "./clip.ts";

const out = captureOutput();

afterAll(() => {
  out.restore();
});

// ---------------------------------------------------------------------------
// runClip (dispatcher)
// ---------------------------------------------------------------------------

describe("runClip (dispatcher)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("throws when the gateway is not running", async () => {
    setFixture({});
    await expect(runClip(["pair"])).rejects.toThrow(
      "Gateway is not running. Start with: nimbus start",
    );
  });

  it("prints usage when no subcommand is given", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await runClip([]);
    expect(out.stdout).toContain("pair");
    expect(out.stdout).toContain("status");
    expect(out.stdout).toContain("revoke");
  });

  // A flag-shaped value is the next FLAG, not a value. Before this guard each of
  // these silently succeeded with nonsense: a device literally named "--scopes",
  // a tag filter of "--limit", a scope list of ["--json"]. None of them are
  // rejected by anything downstream in a way the operator could act on.
  it.each([
    ["pair --label swallows the next flag", ["pair", "--label", "--scopes", "clip"], /clip pair/],
    ["pair --scopes with no value", ["pair", "--scopes"], /clip pair/],
    ["scopes --set swallows the next flag", ["scopes", "chrome", "--set", "--json"], /clip scopes/],
    ["list --tag swallows the next flag", ["list", "--tag", "--limit", "10"], /clip list/],
    ["list --limit with no value", ["list", "--limit"], /clip list/],
  ])("rejects %s", async (_case, argv, usage) => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(argv)).rejects.toThrow(usage);
  });

  it("a bare trailing --tag is rejected, not read as 'no tag'", async () => {
    // The worst of the set: it used to read as "flag absent" and list EVERY clip,
    // so an operator who meant to filter got the opposite of a filter.
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(["list", "--tag"])).rejects.toThrow(/clip list/);
  });

  it("prints usage for unknown subcommand", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await runClip(["bogus"]);
    expect(out.stdout).toContain("pair");
  });

  it("throws for revoke with no label", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(["revoke"])).rejects.toThrow("Usage: nimbus clip revoke");
  });

  it("routes 'pair' through withIpc", async () => {
    const ipc = createMockIpcClient([
      { code: "P1234", expiresAtMs: Date.now() + 120_000, label: "browser" },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["pair"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.pair", params: {} });
    expect(out.stdout).toContain("P1234");
  });

  it("routes 'pair --label <n>' through withIpc with label", async () => {
    const ipc = createMockIpcClient([
      { code: "P9999", expiresAtMs: Date.now() + 120_000, label: "work" },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["pair", "--label", "work"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.pair", params: { label: "work" } });
  });

  it("routes 'pair --scopes <a,b>' through withIpc with parsed scopes", async () => {
    const ipc = createMockIpcClient([
      { code: "P4242", expiresAtMs: Date.now() + 120_000, label: "work", scopes: ["clip"] },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["pair", "--label", "work", "--scopes", "clip,agents"]);
    expect(ipc.calls[0]).toEqual({
      method: "clip.pair",
      params: { label: "work", scopes: ["clip", "agents"] },
    });
  });

  it("throws usage for 'pair --scopes' with no following value", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(["pair", "--scopes"])).rejects.toThrow(
      "Usage: nimbus clip pair [--label <device>] [--scopes <a,b>]",
    );
  });

  it("throws usage for 'pair --scopes' immediately followed by another flag", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    // --scopes with no value, followed by --label: rest[s+1] is "--label", which would otherwise
    // be silently consumed as the (nonsensical) scope list "--label".
    await expect(runClip(["pair", "--scopes", "--label", "work"])).rejects.toThrow(
      "Usage: nimbus clip pair [--label <device>] [--scopes <a,b>]",
    );
  });

  it("does NOT throw for 'pair' with no --scopes flag at all (flag genuinely omitted)", async () => {
    const ipc = createMockIpcClient([
      { code: "P0001", expiresAtMs: Date.now() + 120_000, label: "browser" },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["pair"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.pair", params: {} });
  });

  it("routes 'scopes <label> --set <a,b>' through withIpc", async () => {
    const ipc = createMockIpcClient([{ updated: true, scopes: ["clip", "agents"] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["scopes", "chrome", "--set", "clip,agents"]);
    expect(ipc.calls[0]).toEqual({
      method: "clip.scopes",
      params: { label: "chrome", scopes: ["clip", "agents"] },
    });
    expect(out.stdout).toContain("clip,agents");
  });

  it("throws usage for 'scopes' without a label", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(["scopes"])).rejects.toThrow("Usage: nimbus clip scopes");
  });

  it("throws usage for 'scopes <label>' without --set", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH } });
    await expect(runClip(["scopes", "chrome"])).rejects.toThrow("Usage: nimbus clip scopes");
  });

  it("routes 'status' through withIpc", async () => {
    const ipc = createMockIpcClient([
      {
        devices: [{ label: "chrome", fingerprint: "ff00", scopes: ["clip"] }],
        briefsEnabled: false,
      },
    ]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["status"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.status", params: {} });
    expect(out.stdout).toContain("chrome");
  });

  it("routes 'revoke <label>' through withIpc", async () => {
    const ipc = createMockIpcClient([{ revoked: 1 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["revoke", "chrome"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.revoke", params: { label: "chrome" } });
  });

  it("routes 'revoke --all' as '*' through withIpc", async () => {
    const ipc = createMockIpcClient([{ revoked: 2 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["revoke", "--all"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.revoke", params: { label: "*" } });
    expect(out.stdout).toContain("Revoked 2 token(s).");
  });
});

describe("runClip (dispatcher) — list + delete routing", () => {
  beforeEach(() => out.reset());
  afterEach(() => clearFixture());

  it("routes 'list' through withIpc", async () => {
    const ipc = createMockIpcClient([{ clips: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["list"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.list", params: { limit: 50 } });
  });

  it("routes 'delete <url>' through withIpc", async () => {
    const ipc = createMockIpcClient([{ deleted: 1, matched: 1 }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
    });
    await runClip(["delete", "https://a.com/p"]);
    expect(ipc.calls[0]).toEqual({ method: "clip.delete", params: { target: "https://a.com/p" } });
  });
});
