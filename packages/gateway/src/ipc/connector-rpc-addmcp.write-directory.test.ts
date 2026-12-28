import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LazyConnectorMesh } from "../connectors/lazy-mesh/mesh.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { createMockVault } from "../vault/mock.ts";
import { dispatchConnectorRpc } from "./connector-rpc.ts";
import {
  configDir,
  dataDir,
  fakeRoot,
  type GateResult,
  rpcErrorOf,
  sandboxDir,
  setupConnectorRpcAddmcpTests,
  stubExecutor,
} from "./testing/connector-rpc-addmcp.test-helpers.ts";

const fixture = setupConnectorRpcAddmcpTests();
const { opts, rowOf } = fixture;

describe("connector.addMcp — a sandbox leaf left by an earlier registration", () => {
  // A REAL mesh over a temp sandbox root supplies the clear-or-refuse step; everything else stays
  // faked. `removeUserMcpSandbox` is best-effort, so a lock can leave the deterministic leaf behind.
  const realRoots: string[] = [];
  const realMeshes: LazyConnectorMesh[] = [];
  afterEach(async () => {
    for (const m of realMeshes.splice(0)) await m.disconnect();
    for (const r of realRoots.splice(0)) rmSync(r, { recursive: true, force: true });
  });

  function realMesh(removeSandboxDir?: (dir: string) => void): LazyConnectorMesh {
    const root = mkdtempSync(join(tmpdir(), "nimbus-addmcp-sbx-"));
    realRoots.push(root);
    const mesh = new LazyConnectorMesh(
      {
        runtimeDir: join(root, "data"),
        baseConfigDir: join(root, "config"),
        profile: { name: "default", separate: false, source: "default" as const },
        configDir: join(root, "config"),
        dataDir: join(root, "data"),
        logDir: join(root, "log"),
        socketPath: join(root, "sock"),
        extensionsDir: join(root, "ext"),
        tempDir: join(root, "tmp"),
        sandboxDir: join(root, "sandbox"),
      },
      createMockVault(),
      removeSandboxDir === undefined ? {} : { removeSandboxDir },
    );
    realMeshes.push(mesh);
    return mesh;
  }

  test("a stale leaf holding a file is cleared after approval, then the row is stored", async () => {
    const mesh = realMesh();
    const leaf = mesh.userMcpSandboxLeaf("mcp_reused");
    mkdirSync(leaf, { recursive: true });
    writeFileSync(join(leaf, "left-behind.txt"), "the previous registration's data");
    const { exec, calls } = stubExecutor("proceed");
    const registered: string[] = [];
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec, registered, mesh),
      method: "connector.addMcp",
      params: { serviceId: "mcp_reused", argv: ["node"] },
    });
    expect(r).toMatchObject({ kind: "hit", value: { ok: true, serviceId: "mcp_reused" } });
    expect(calls).toHaveLength(1);
    expect(existsSync(leaf)).toBe(false);
    expect(rowOf("mcp_reused")).not.toBeNull();
    expect(registered).toEqual(["mcp_reused"]);
  });

  test("a leaf that cannot be cleared REFUSES after approval: no row, nothing registered", async () => {
    const mesh = realMesh(() => {
      throw new Error("EBUSY: resource busy or locked");
    });
    const leaf = mesh.userMcpSandboxLeaf("mcp_locked");
    mkdirSync(leaf, { recursive: true });
    const { exec, calls } = stubExecutor("proceed");
    const registered: string[] = [];
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...opts(exec, registered, mesh),
        method: "connector.addMcp",
        params: { serviceId: "mcp_locked", argv: ["node"] },
      }),
    );
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe(
      `ERR_USER_MCP_SANDBOX_NOT_CLEAN: ${leaf} could not be cleared; stop any process using it and retry`,
    );
    expect(calls).toHaveLength(1); // the owner WAS asked; the refusal comes after the gate
    expect(rowOf("mcp_locked")).toBeNull();
    expect(registered).toEqual([]);
  });

  test("no leftover leaf: nothing is deleted and the row is stored", async () => {
    const deleted: string[] = [];
    const mesh = realMesh((dir) => {
      deleted.push(dir);
    });
    const { exec } = stubExecutor("proceed");
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec, [], mesh),
      method: "connector.addMcp",
      params: { serviceId: "mcp_fresh", argv: ["node"] },
    });
    expect(r).toMatchObject({ kind: "hit", value: { ok: true, serviceId: "mcp_fresh" } });
    expect(deleted).toEqual([]);
    expect(rowOf("mcp_fresh")).not.toBeNull();
  });

  test("a rejected gate never touches the leaf", async () => {
    const mesh = realMesh();
    const leaf = mesh.userMcpSandboxLeaf("mcp_denied");
    mkdirSync(leaf, { recursive: true });
    const { exec } = stubExecutor({ status: "rejected", reason: "no" });
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec, [], mesh),
      method: "connector.addMcp",
      params: { serviceId: "mcp_denied", argv: ["node"] },
    });
    expect(existsSync(leaf)).toBe(true);
  });
});

// Phase 28 AD5b-2 (I15): a registration that names a write directory.
describe("connector.addMcp — a write directory (AD5b-2)", () => {
  const outDir = join(fakeRoot, "work", "out");
  const DIR = { isDirectory: () => true, isSymbolicLink: () => false };

  function writeOpts(
    exec: ToolExecutor,
    over: {
      canConfine?: string | null;
      release?: boolean | "registered";
      scan?: "clean" | "marker";
      realpath?: (p: string) => string;
      released?: string[];
      registered?: string[];
    } = {},
  ) {
    const base = opts(exec, over.registered ?? []);
    return {
      ...base,
      connectorMesh: {
        ensureUserMcpRunning: async () => {},
        userMcpProtectedRoots: () => [dataDir, configDir, sandboxDir],
        ensureUserMcpSandboxClean: async () => true,
        userMcpSandboxLeaf: (id: string) => join(sandboxDir, `user_${id}`),
        releaseUserMcpGrantsUnlessRegistered: async (id: string) => {
          over.released?.push(id);
          return over.release ?? true;
        },
        userMcpWriteCanConfine: () => over.canConfine ?? null,
        userMcpWriteDirDeps: () => ({
          platform: process.platform,
          realpath: (p: string) => (over.realpath ?? ((x: string) => x))(p),
          lstat: () => DIR,
          exists: () => false,
          homeDir: join(fakeRoot, "home"),
          tmpDir: join(fakeRoot, "tmp"),
          pathEntries: [],
          appDataDirs: [],
          protectedRoots: () => [dataDir, configDir, sandboxDir],
          iacWorkdirs: () => [],
          serverCodePaths: () => [],
          scan: () => over.scan ?? "clean",
        }),
      } as never,
    };
  }

  const params = { serviceId: "mcp_writer", argv: ["node"], writePaths: [outDir] };
  const writeRowOf = (id: string): string | undefined =>
    (
      fixture.db
        .query("SELECT write_paths_json FROM user_mcp_connector WHERE service_id = ?")
        .get(id) as {
        write_paths_json: string;
      } | null
    )?.write_paths_json;

  test("a person on a declared connection: the gate sees the write directory and the platform, the row stores it, the reply reports it", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const released: string[] = [];
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...writeOpts(exec, { released }),
      clientKind: "cli",
      method: "connector.addMcp",
      params,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.payload).toMatchObject({
      serviceId: "mcp_writer",
      writePaths: [outDir],
      writePlatform: process.platform,
    });
    expect(writeRowOf("mcp_writer")).toBe(JSON.stringify([outDir]));
    expect(r).toMatchObject({ kind: "hit", value: { ok: true, writePaths: [outDir] } });
    // The permissions an earlier registration left are released after the answer, before the row.
    expect(released).toEqual(["mcp_writer"]);
  });

  test("a registration with NO write directory: the payload has neither key and no rule fact is read", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...opts(exec),
      method: "connector.addMcp",
      params: { serviceId: "mcp_plain", argv: ["node"] },
    });
    const payload = calls[0]?.payload as Record<string, unknown>;
    expect("writePaths" in payload).toBe(false);
    expect("writePlatform" in payload).toBe(false);
    expect(writeRowOf("mcp_plain")).toBe("[]");
    expect(r).toMatchObject({ kind: "hit", value: { ok: true, writePaths: [] } });
  });

  test("an undeclared, an mcp and an http connection are refused before any prompt, and nothing is stored", async () => {
    for (const clientKind of [undefined, "unknown", "mcp", "http"] as const) {
      const { exec, calls } = stubExecutor("proceed");
      const err = await rpcErrorOf(
        dispatchConnectorRpc({
          getEnforcedPolicy: () => undefined,
          ...writeOpts(exec),
          ...(clientKind === undefined ? {} : { clientKind: clientKind as never }),
          method: "connector.addMcp",
          params,
        }),
      );
      expect(err.message).toContain("ERR_USER_MCP_WRITE_GRANT_CLIENT");
      expect(calls).toHaveLength(0);
      expect(writeRowOf("mcp_writer")).toBeUndefined();
    }
  });

  test("an OS whose sandbox cannot confine the grant refuses before any prompt (OR-AD-30)", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, { canConfine: "this OS cannot confine a write directory" }),
        clientKind: "ui",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe(
      "ERR_USER_MCP_WRITE_PATH_REFUSED: this OS cannot confine a write directory",
    );
    expect(calls).toHaveLength(0);
    expect(writeRowOf("mcp_writer")).toBeUndefined();
  });

  test("a directory the placement rule refuses never prompts", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, { scan: "marker" }),
        clientKind: "cli",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toContain("ERR_USER_MCP_WRITE_PATH_REFUSED");
    expect(calls).toHaveLength(0);
  });

  test("an answer that did not come from a person is a decline with its own code, and nothing is stored (OR-AD-33)", async () => {
    const { exec, calls } = stubExecutor({ status: "rejected", reason: "declined" });
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec),
        clientKind: "cli",
        agentAnswerWasNonHuman: () => true,
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toContain("ERR_USER_MCP_WRITE_GRANT_NOT_A_PERSON");
    expect(calls).toHaveLength(1);
    expect(writeRowOf("mcp_writer")).toBeUndefined();
  });

  test("a decline by the person is the gate result, unchanged", async () => {
    const { exec } = stubExecutor({ status: "rejected", reason: "declined" });
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...writeOpts(exec),
      clientKind: "cli",
      agentAnswerWasNonHuman: () => false,
      method: "connector.addMcp",
      params,
    });
    expect(r).toEqual({ kind: "hit", value: { status: "rejected", reason: "declined" } });
    expect(writeRowOf("mcp_writer")).toBeUndefined();
  });

  test("permissions left by an earlier registration that cannot be removed refuse AFTER approval: no row", async () => {
    const { exec } = stubExecutor("proceed");
    const registered: string[] = [];
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, { release: false, registered }),
        clientKind: "cli",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toContain("ERR_USER_MCP_GRANTS_NOT_CLEAN");
    expect(writeRowOf("mcp_writer")).toBeUndefined();
    expect(registered).toEqual([]);
  });

  test("the same release runs for a registration with no write directory (its read permissions too)", async () => {
    const { exec } = stubExecutor("proceed");
    const released: string[] = [];
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...writeOpts(exec, { released }),
      method: "connector.addMcp",
      params: { serviceId: "mcp_reader", argv: ["node"] },
    });
    expect(released).toEqual(["mcp_reader"]);
  });

  test("the directory gained a marker folder while the prompt was open: refused after approval, nothing stored or released", async () => {
    const over: Parameters<typeof writeOpts>[1] = { released: [], registered: [] };
    const exec = {
      // The owner approves; meanwhile the directory changed.
      async gate(): Promise<GateResult> {
        over.scan = "marker";
        return "proceed";
      },
    } as unknown as ToolExecutor;
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, over),
        clientKind: "cli",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toContain("ERR_USER_MCP_WRITE_PATH_REFUSED");
    expect(writeRowOf("mcp_writer")).toBeUndefined();
    expect(over.released).toEqual([]);
    expect(over.registered).toEqual([]);
  });

  test("the registration resolves to something else after approval (a link appeared on the way): refused, run it again", async () => {
    const over: Parameters<typeof writeOpts>[1] = { released: [] };
    const moved = join(fakeRoot, "work", "elsewhere");
    const exec = {
      async gate(): Promise<GateResult> {
        over.realpath = (p) => (p === outDir ? moved : p);
        return "proceed";
      },
    } as unknown as ToolExecutor;
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, over),
        clientKind: "cli",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toContain("ERR_USER_MCP_CHANGED_DURING_APPROVAL");
    expect(writeRowOf("mcp_writer")).toBeUndefined();
    expect(over.released).toEqual([]);
  });

  test("the id was registered while this request waited: the duplicate is refused and NOTHING of the live registration is revoked", async () => {
    const { exec } = stubExecutor("proceed");
    const registered: string[] = [];
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec, { release: "registered", registered }),
        clientKind: "cli",
        method: "connector.addMcp",
        params,
      }),
    );
    expect(err.message).toBe("User MCP connector already exists: mcp_writer");
    expect(writeRowOf("mcp_writer")).toBeUndefined();
    expect(registered).toEqual([]);
  });

  test("writePaths that is not an array of strings is a parameter error", async () => {
    const { exec, calls } = stubExecutor("proceed");
    const err = await rpcErrorOf(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...writeOpts(exec),
        clientKind: "cli",
        method: "connector.addMcp",
        params: { ...params, writePaths: "/x" },
      }),
    );
    expect(err.rpcCode).toBe(-32602);
    expect(calls).toHaveLength(0);
  });
});
