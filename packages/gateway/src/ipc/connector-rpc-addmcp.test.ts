/**
 * `connector.addMcp` resolves and validates BEFORE the owner is prompted, so the HITL gate (and
 * through it the consent prompt, the audit row and the I29 egress row) carries the FINAL values the
 * row will store — absolute command, canonical read paths, normalised hosts — and an invalid
 * request never reaches the gate at all.
 *
 * `which`/`realpath` are injected through the dispatcher's test seams (DI, never `mock.module`), so
 * nothing here touches the real filesystem or PATH.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ResolvedUserMcpRegistration } from "../connectors/user-mcp-registration.ts";
import { buildAddMcpConsentPayload, dispatchConnectorRpc } from "./connector-rpc.ts";
import { defaultUserMcpRealpath, defaultUserMcpWhich } from "./connector-rpc-handlers/config.ts";
import {
  dataDir,
  nodeBin,
  notesDir,
  reachRunner,
  rpcErrorOf,
  setupConnectorRpcAddmcpTests,
  stubExecutor,
  WIN_RUNNER,
} from "./testing/connector-rpc-addmcp.test-helpers.ts";

const HEALTHY_LINUX = reachRunner({ platform: "linux", fullyActive: true, reason: null });
const DEGRADED_LINUX = reachRunner({
  platform: "linux",
  fullyActive: false,
  reason: "helper missing",
});
const DARWIN_RUNNER = reachRunner({
  platform: "darwin",
  fullyActive: true,
  scope: "per_port",
  reason: "m",
});

const { known, opts, rowOf } = setupConnectorRpcAddmcpTests();

describe("connector.addMcp — argv is stored verbatim", () => {
  test("a command path containing a space stays ONE token", async () => {
    const { exec } = stubExecutor("proceed");
    const cmd = "C:\\Users\\Jane Doe\\x.exe";
    known.add(cmd);
    try {
      const r = await dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...opts(exec),
        method: "connector.addMcp",
        params: { serviceId: "mcp_spaced", argv: [cmd] },
      });
      expect(r).toMatchObject({ kind: "hit", value: { ok: true, serviceId: "mcp_spaced" } });
    } finally {
      known.delete(cmd);
    }
    const row = rowOf("mcp_spaced");
    expect(row?.command).toBe(cmd);
    expect(row?.args_json).toBe("[]");
  });
});

describe("connector.addMcp — invalid requests never reach the gate", () => {
  test("a read path inside dataDir is refused with ERR_USER_MCP_READ_PATH_PROTECTED, no consent asked", async () => {
    const inside = join(dataDir, "nimbus.db");
    known.add(inside);
    const { exec, calls } = stubExecutor("proceed");
    try {
      const err = await rpcErrorOf(
        dispatchConnectorRpc({
          getEnforcedPolicy: () => undefined,
          ...opts(exec),
          method: "connector.addMcp",
          params: { serviceId: "mcp_snoop", argv: ["node", "s.js"], readPaths: [inside] },
        }),
      );
      expect(err.rpcCode).toBe(-32602);
      expect(err.message.startsWith("ERR_USER_MCP_READ_PATH_PROTECTED")).toBe(true);
    } finally {
      known.delete(inside);
    }
    expect(calls).toHaveLength(0);
    expect(rowOf("mcp_snoop")).toBeNull();
  });

  test.each([
    ["both argv and commandLine", { argv: ["node"], commandLine: "node" }],
    ["neither argv nor commandLine", {}],
    ["argv not a string array", { argv: ["node", 3] }],
    ["readPaths not a string array", { argv: ["node"], readPaths: "x" }],
    ["netHosts not a string array", { argv: ["node"], netHosts: [1] }],
    ["modelAccess not a boolean", { argv: ["node"], modelAccess: "yes" }],
    ["unknown command", { argv: ["no-such-binary-xyz"] }],
    ["invalid host", { argv: ["node"], netHosts: ["https://x.example.com/"] }],
  ])("%s -> -32602 and the gate is never called", async (_label, extra) => {
    const { exec, calls } = stubExecutor("proceed");
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...opts(exec),
        resolveCommand: (c: string) => (c === "node" ? nodeBin : null),
        method: "connector.addMcp",
        params: { serviceId: "mcp_bad", ...extra },
      }),
    );
    expect(err.rpcCode).toBe(-32602);
    expect(calls).toHaveLength(0);
  });

  test("a built-in id and an invalid id are refused before the gate", async () => {
    const { exec, calls } = stubExecutor("proceed");
    for (const serviceId of ["github", "not-mcp"]) {
      const err = await rpcErrorOf(
        dispatchConnectorRpc({
          getEnforcedPolicy: () => undefined,
          ...opts(exec),
          method: "connector.addMcp",
          params: { serviceId, argv: ["node"] },
        }),
      );
      expect(err.rpcCode).toBe(-32602);
    }
    expect(calls).toHaveLength(0);
  });

  test("a missing connector mesh is -32603 before the gate", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const { connectorMesh: _omit, ...rest } = opts(exec);
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...rest,
        method: "connector.addMcp",
        params: { serviceId: "mcp_x", argv: ["node"] },
      }),
    );
    expect(err.rpcCode).toBe(-32603);
    expect(calls).toHaveLength(0);
  });
});

describe("connector.addMcp — the owner approves the resolved grants", () => {
  const params = {
    serviceId: "MCP_Notes",
    argv: ["node", "server.js", "--stdio"],
    readPaths: [notesDir],
    netHosts: ["API.Example.com:443"],
    modelAccess: true,
  };
  const expectedReadPaths =
    process.platform === "win32" ? [notesDir] : [notesDir, dirname(nodeBin)];
  const expectedPayload: Record<string, unknown> = {
    serviceId: "mcp_notes",
    command: nodeBin,
    args: ["server.js", "--stdio"],
    readPaths: expectedReadPaths,
    netHosts: ["api.example.com:443"],
    modelAccess: true,
    networkNote:
      "any internet host, and a private-network host may fail (Windows cannot limit this to api.example.com:443)",
  };

  test("the gate is called once with exactly the resolved payload; approval stores the grants", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const registered: string[] = [];
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec, registered),
      method: "connector.addMcp",
      params,
    });
    expect(r).toMatchObject({ kind: "hit", value: { ok: true, serviceId: "mcp_notes" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.type).toBe("connector.addMcp");
    // JSON round-trip: the transform the audit and egress sinks apply (#808).
    expect(JSON.parse(JSON.stringify(calls[0]?.payload))).toEqual(expectedPayload);
    expect(rowOf("mcp_notes")).toEqual({
      command: nodeBin,
      args_json: JSON.stringify(["server.js", "--stdio"]),
      read_paths_json: JSON.stringify(expectedReadPaths),
      net_hosts_json: JSON.stringify(["api.example.com:443"]),
      model_access: 1,
    });
    expect(registered).toEqual(["mcp_notes"]);
  });

  test("rejection stores nothing and registers nothing", async () => {
    const { exec, calls } = stubExecutor({ status: "rejected", reason: "no" });
    const registered: string[] = [];
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec, registered),
      method: "connector.addMcp",
      params,
    });
    expect(r).toEqual({ kind: "hit", value: { status: "rejected", reason: "no" } });
    expect(calls).toHaveLength(1);
    expect(rowOf("mcp_notes")).toBeNull();
    expect(registered).toEqual([]);
  });

  test("no networkNote without hosts, and modelAccess defaults to false", async () => {
    const { exec, calls } = stubExecutor("proceed");
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec),
      method: "connector.addMcp",
      params: { serviceId: "mcp_quiet", argv: ["node"] },
    });
    const payload = calls[0]?.payload as Record<string, unknown>;
    expect(Object.keys(payload).sort()).toEqual(
      ["args", "command", "modelAccess", "netHosts", "readPaths", "serviceId"].sort(),
    );
    expect(payload["modelAccess"]).toBe(false);
    expect(rowOf("mcp_quiet")?.model_access).toBe(0);
  });

  test("commandLine is still accepted (whitespace-split, compatibility)", async () => {
    const { exec, calls } = stubExecutor("proceed");
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec),
      method: "connector.addMcp",
      params: { serviceId: "mcp_legacy", commandLine: "node server.js" },
    });
    const legacy = calls[0]?.payload as Record<string, unknown>;
    expect(legacy["command"]).toBe(nodeBin);
    expect(rowOf("mcp_legacy")?.args_json).toBe(JSON.stringify(["server.js"]));
  });
});

describe("buildAddMcpConsentPayload — the runner is passed in, not the OS name", () => {
  const resolved: ResolvedUserMcpRegistration = {
    serviceId: "mcp_net",
    command: "/opt/bin/node",
    args: [],
    readPaths: [],
    netHosts: ["api.example.com"],
    modelAccess: false,
    writePaths: [],
  };

  test("win32 with hosts says Windows cannot limit it", () => {
    expect(String(buildAddMcpConsentPayload(resolved, WIN_RUNNER)["networkNote"])).toContain(
      "Windows cannot limit",
    );
  });

  test("no runner with hosts says the reach is not known, never silence", () => {
    expect(buildAddMcpConsentPayload(resolved, undefined)["networkNote"]).toBe(
      "not known here (the sandbox is not available to ask)",
    );
  });

  test("no hosts carries no note on any runner", () => {
    for (const r of [WIN_RUNNER, DARWIN_RUNNER, DEGRADED_LINUX, undefined]) {
      expect("networkNote" in buildAddMcpConsentPayload({ ...resolved, netHosts: [] }, r)).toBe(
        false,
      );
    }
  });

  test("darwin with hosts says it limits ports, not hosts", () => {
    expect(String(buildAddMcpConsentPayload(resolved, DARWIN_RUNNER)["networkNote"])).toContain(
      "macOS cannot limit this to api.example.com",
    );
  });

  test("add --mcp on degraded Linux gets a note, on healthy Linux none", () => {
    expect(buildAddMcpConsentPayload(resolved, DEGRADED_LINUX)["networkNote"]).toBe(
      "the whole network (this machine cannot limit it to api.example.com: helper missing)",
    );
    expect("networkNote" in buildAddMcpConsentPayload(resolved, HEALTHY_LINUX)).toBe(false);
  });
});

describe("connector.addMcp — the runner reaches the prompt through dispatchConnectorRpc", () => {
  test("a win32 runner puts 'Windows cannot limit' in the gated action, never 'not known here'", async () => {
    const { exec, calls } = stubExecutor("proceed");
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec),
      method: "connector.addMcp",
      params: {
        serviceId: "mcp_notes",
        argv: ["node", "server.js"],
        readPaths: [notesDir],
        netHosts: ["api.example.com"],
      },
    });
    const note = String(JSON.parse(JSON.stringify(calls[0]?.payload ?? {}))["networkNote"]);
    expect(note).toContain("Windows cannot limit");
    expect(note).not.toContain("not known here");
  });
});

describe("connector.addMcp — no platform", () => {
  test("refuses -32603 before the gate rather than guessing the host OS", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const { platform: _omit, ...rest } = opts(exec);
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...rest,
        method: "connector.addMcp",
        params: { serviceId: "mcp_x", argv: ["node"] },
      }),
    );
    expect(err.rpcCode).toBe(-32603);
    expect(calls).toHaveLength(0);
  });
});

describe("connector.addMcp — production seam defaults", () => {
  test("realpath defaults to realpathSync.native and which to Bun.which", () => {
    // The JS `realpathSync` keeps the caller's spelling: it does not return the on-disk case on a
    // case-insensitive volume (APFS, NTFS) nor expand Windows 8.3 short names, so a protected
    // folder could be named past the overlap check. Pinned by identity because the native
    // behaviour cannot be exercised portably; the case-folding test below covers it where it can.
    expect(defaultUserMcpRealpath).toBe(realpathSync.native);
    expect(defaultUserMcpWhich).toBe(Bun.which);
  });

  test("on a case-insensitive volume the default returns the ON-DISK case", () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-addmcp-case-"));
    try {
      const real = join(root, "CaseDir");
      mkdirSync(real);
      const asked = join(root, "casedir");
      let caseInsensitive = true;
      try {
        realpathSync(asked);
      } catch {
        caseInsensitive = false;
      }
      // Self-validating: on a case-sensitive volume the premise does not hold, so there is
      // nothing to assert beyond the identity pin above.
      if (!caseInsensitive) return;
      expect(basename(defaultUserMcpRealpath(asked))).toBe("CaseDir");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
