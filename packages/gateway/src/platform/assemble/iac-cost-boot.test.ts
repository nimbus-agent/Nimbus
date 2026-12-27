import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import { ensureFullSqlite } from "../sqlite-runtime.ts";
import { iacCostMeshOptions, userMcpCanConfineFrom } from "./iac-cost-boot.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function pathsIn(demo = false): PlatformPaths {
  const root = mkdtempSync(join(tmpdir(), "nimbus-iac-cost-boot-"));
  roots.push(root);
  mkdirSync(join(root, "config"));
  return {
    runtimeDir: join(root, "data"),
    baseConfigDir: join(root, "config"),
    profile: { name: "default", separate: false, source: "default" as const },
    configDir: join(root, "config"),
    dataDir: join(root, "data"),
    logDir: join(root, "log"),
    socketPath: join(root, "sock"),
    extensionsDir: join(root, "ext"),
    tempDir: join(root, "tmp"),
    sandboxDir: join(root, "cache", "sandbox"),
    ...(demo ? { demo: true as const } : {}),
  };
}

const runner: SandboxRunner = {
  platform: "linux",
  spawn: () => {
    throw new Error("not in this test");
  },
  isFullyActive: () => true,
  degradedReason: () => null,
  canConfine: (p) => (p.id === "deny" ? "no" : null),
};

ensureFullSqlite();

describe("iacCostMeshOptions (Phase 8 S5c)", () => {
  test("with a sandbox runner: a runner handle and a live estimator", () => {
    const paths = pathsIn();
    const db = new Database(":memory:");
    const o = iacCostMeshOptions({ db, vault: createMockVault(), paths, sandboxRunner: runner });
    expect(typeof o.iacInfracost?.run).toBe("function");
    expect(typeof o.iacInfracost?.killAll).toBe("function");
    expect(o.iacCostEstimator?.()).toBe("history");
    writeFileSync(join(paths.configDir, "nimbus.toml"), '[iac]\ncost_estimator = "infracost"\n');
    expect(o.iacCostEstimator?.()).toBe("infracost");
    db.close();
  });

  test("no runner for a demo-rooted gateway or without a sandbox runner", () => {
    const db = new Database(":memory:");
    expect(
      iacCostMeshOptions({
        db,
        vault: createMockVault(),
        paths: pathsIn(true),
        sandboxRunner: runner,
      }),
    ).toEqual({});
    expect(iacCostMeshOptions({ db, vault: createMockVault(), paths: pathsIn() })).toEqual({});
    db.close();
  });

  test("userMcpCanConfine is derived from the sandbox runner", () => {
    expect(userMcpCanConfineFrom(undefined)).toEqual({});
    const { userMcpCanConfine } = userMcpCanConfineFrom(runner);
    expect(
      userMcpCanConfine?.({
        id: "ok",
        permissions: { network: [], filesystem: { read: [], write: [] } },
      }),
    ).toBeNull();
    expect(
      userMcpCanConfine?.({
        id: "deny",
        permissions: { network: [], filesystem: { read: [], write: [] } },
      }),
    ).toBe("no");
  });
});
