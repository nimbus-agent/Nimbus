import { describe, expect, test } from "bun:test";
import type { ToolExecutor } from "../engine/executor.ts";
import { createMockVault } from "../vault/mock.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { buildReadGcpKeyPath, dispatchConnectorRpc } from "./connector-rpc.ts";
import { ConnectorRpcError } from "./connector-rpc-shared.ts";
import { makeIndex } from "./testing/connector-rpc.test-helpers.ts";

const baseOpts = {
  vault: {} as unknown as NimbusVault,
  openUrl: async (_url: string): Promise<void> => {},
  syncScheduler: undefined,
} as const;

describe("connector.setConfig", () => {
  test("returns miss for unknown method", async () => {
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      method: "connector.unknown",
      params: {},
    });
    expect(r.kind).toBe("miss");
  });

  test("sets intervalMs only", async () => {
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      method: "connector.setConfig",
      params: { serviceId: "github", intervalMs: 120000 },
    });
    expect(r.kind).toBe("hit");
    const v = (
      r as {
        kind: "hit";
        value: { service: string; intervalMs: number | null; enabled: boolean | null };
      }
    ).value;
    expect(v.service).toBe("github");
    expect(v.intervalMs).toBe(120000);
    expect(v.enabled).toBeNull();
  });

  test("sets enabled=false only (pause)", async () => {
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      method: "connector.setConfig",
      params: { serviceId: "github", enabled: false },
    });
    expect(r.kind).toBe("hit");
    const v = (
      r as {
        kind: "hit";
        value: { service: string; intervalMs: number | null; enabled: boolean | null };
      }
    ).value;
    expect(v.service).toBe("github");
    expect(v.intervalMs).toBeNull();
    expect(v.enabled).toBe(false);
  });

  test("sets intervalMs and enabled=true together", async () => {
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      method: "connector.setConfig",
      params: { serviceId: "github", intervalMs: 120000, enabled: true },
    });
    expect(r.kind).toBe("hit");
    const v = (
      r as {
        kind: "hit";
        value: { service: string; intervalMs: number | null; enabled: boolean | null };
      }
    ).value;
    expect(v.service).toBe("github");
    expect(v.intervalMs).toBe(120000);
    expect(v.enabled).toBe(true);
  });

  test("rejects missing serviceId", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...baseOpts,
        localIndex: makeIndex(),
        method: "connector.setConfig",
        params: {},
      }),
    ).rejects.toBeInstanceOf(ConnectorRpcError);
  });

  test("rejects unregistered serviceId", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...baseOpts,
        localIndex: makeIndex(),
        method: "connector.setConfig",
        params: { serviceId: "slack" },
      }),
    ).rejects.toBeInstanceOf(ConnectorRpcError);
  });

  test("rejects invalid intervalMs (zero)", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...baseOpts,
        localIndex: makeIndex(),
        method: "connector.setConfig",
        params: { serviceId: "github", intervalMs: 0 },
      }),
    ).rejects.toBeInstanceOf(ConnectorRpcError);
  });

  test("rejects invalid intervalMs (non-finite)", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...baseOpts,
        localIndex: makeIndex(),
        method: "connector.setConfig",
        params: { serviceId: "github", intervalMs: Number.POSITIVE_INFINITY },
      }),
    ).rejects.toBeInstanceOf(ConnectorRpcError);
  });

  test("floors fractional intervalMs", async () => {
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      method: "connector.setConfig",
      params: { serviceId: "github", intervalMs: 90000.9 },
    });
    expect(r.kind).toBe("hit");
    const v = (r as { kind: "hit"; value: { intervalMs: number | null } }).value;
    expect(v.intervalMs).toBe(90000);
  });

  test("delegates to syncScheduler.setInterval and resume when provided", async () => {
    const calls: string[] = [];
    const syncScheduler = {
      setInterval: (id: string, ms: number) => {
        calls.push(`setInterval:${id}:${ms}`);
      },
      pause: (id: string) => {
        calls.push(`pause:${id}`);
      },
      resume: (id: string) => {
        calls.push(`resume:${id}`);
      },
    } as never;
    const r = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      syncScheduler,
      method: "connector.setConfig",
      params: { serviceId: "github", intervalMs: 60000, enabled: true },
    });
    expect(r.kind).toBe("hit");
    expect(calls).toContain("setInterval:github:60000");
    expect(calls).toContain("resume:github");
  });

  test("delegates to syncScheduler.pause when enabled=false", async () => {
    const calls: string[] = [];
    const syncScheduler = {
      setInterval: (_id: string, _ms: number) => {},
      pause: (id: string) => {
        calls.push(`pause:${id}`);
      },
      resume: (_id: string) => {},
    } as never;
    await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: makeIndex(),
      syncScheduler,
      method: "connector.setConfig",
      params: { serviceId: "github", enabled: false },
    });
    expect(calls).toContain("pause:github");
  });
});

describe("connector.startAuth deprecated alias — REMOVED (2026-09-10)", () => {
  // The alias shipped in S4-F2 with a note that it would be deleted "in Phase 5 once the desktop
  // UI has migrated entirely to connector.auth". Phases 5 and 6 both closed with it still routing.
  // It is gone now, and gone means it dispatches like any other unknown method: a `miss`, which
  // the server turns into -32601. Asserting `miss` rather than `rejects` is the point — an alias
  // that threw a connector-shaped error would be indistinguishable from one still wired up.
  test("connector.startAuth is no longer routed and returns a miss", async () => {
    const idx = makeIndex();
    const gone = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: idx,
      method: "connector.startAuth",
      params: { service: "totally-not-a-real-connector" },
    });
    expect(gone.kind).toBe("miss");
  });

  test("connector.auth itself still routes to the auth handler", async () => {
    const idx = makeIndex();
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        ...baseOpts,
        localIndex: idx,
        method: "connector.auth",
        params: { service: "totally-not-a-real-connector" },
      }),
    ).rejects.toBeDefined();
  });

  test("an unknown connector method returns a miss too", async () => {
    const idx = makeIndex();
    const miss = await dispatchConnectorRpc({
      getEnforcedPolicy: () => undefined,
      ...baseOpts,
      localIndex: idx,
      method: "connector.unknownMethod",
      params: {},
    });
    expect(miss.kind).toBe("miss");
  });
});

describe("connector.detectLocalAuth / connector.adoptLocalAuth routing", () => {
  test("adoptLocalAuth without a toolExecutor is an internal error, never an ungated write", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        method: "connector.adoptLocalAuth",
        params: { source: "aws", profile: "dev" },
        vault: createMockVault(),
        localIndex: makeIndex(),
        openUrl: async () => {},
        syncScheduler: undefined,
      }),
    ).rejects.toThrow(/requires a toolExecutor/);
  });

  test("detectLocalAuth rejects an unknown source before touching the host", async () => {
    await expect(
      dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        method: "connector.detectLocalAuth",
        params: { sources: ["svn"] },
        vault: createMockVault(),
        localIndex: makeIndex(),
        openUrl: async () => {},
        syncScheduler: undefined,
      }),
    ).rejects.toThrow(/sources must be an array/);
  });

  test("detectLocalAuth with a valid source reaches the real detector and returns one finding", async () => {
    // No unit test elsewhere drives `detectLocalAuth` THROUGH the real dispatcher — every other
    // test either throws before this line (above) or exercises `detectLocalAuth` directly,
    // bypassing routing entirely. `detectAws` never throws (an absent/misconfigured CLI is a
    // valid `status`, not an error), so this is deterministic on every machine and OS regardless
    // of whether the aws CLI is actually installed here — only the finding's `status` varies,
    // which this test does not assert on. PATH is still forced empty, the same technique the
    // adopt sibling test below uses: without it, a machine/CI runner with a real `aws` binary on
    // PATH spawns a real subprocess (worst case `LOCAL_AUTH_CLI_TIMEOUT_MS` = 10s) instead of a
    // deterministic, instant "not found".
    const prevPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      const hit = await dispatchConnectorRpc({
        getEnforcedPolicy: () => undefined,
        method: "connector.detectLocalAuth",
        params: { sources: ["aws"] },
        vault: createMockVault(),
        localIndex: makeIndex(),
        openUrl: async () => {},
        syncScheduler: undefined,
      });
      expect(hit.kind).toBe("hit");
      const value = (hit as { kind: "hit"; value: unknown }).value;
      expect(Array.isArray(value)).toBe(true);
      const findings = value as Array<{ source: string }>;
      expect(findings).toHaveLength(1);
      expect(findings[0]?.source).toBe("aws");
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
    }
  });

  test("adoptLocalAuth with a toolExecutor reaches real target resolution and refuses cleanly", async () => {
    // Same gap as above, mirrored for adopt: no test reaches past the toolExecutor-undefined
    // check into the real `adoptLocalAuth` call. Forcing PATH empty makes every local CLI report
    // "not found" DETERMINISTICALLY — the same technique the CI-env isolation fix in
    // packages/cli/src/commands/init.test.ts uses — so this does not depend on whether THIS
    // machine (dev box or CI runner) happens to have a working aws/gh/kubectl login configured.
    const prevPath = process.env["PATH"];
    process.env["PATH"] = "";
    try {
      const toolExecutor = {
        gate: async () => "proceed" as const,
      } as unknown as ToolExecutor;
      await expect(
        dispatchConnectorRpc({
          getEnforcedPolicy: () => undefined,
          method: "connector.adoptLocalAuth",
          params: { source: "aws" },
          vault: createMockVault(),
          localIndex: makeIndex(),
          openUrl: async () => {},
          syncScheduler: undefined,
          toolExecutor,
        }),
      ).rejects.toThrow(/ERR_LOCAL_AUTH_SOURCE_UNAVAILABLE/);
    } finally {
      if (prevPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = prevPath;
    }
  });
});

describe("buildReadGcpKeyPath", () => {
  // Pins the WIRING at `connector.adoptLocalAuth`'s call site, not just `adoptLocalAuth`'s
  // behaviour under an injected stub. `adopt-local-auth.test.ts`'s whole suite supplies its own
  // `readGcpKeyPath` and never exercises this line — a swap from `gcp.credentials_json_path` to
  // `gcp.project_id` here leaves that entire suite green while making the gcloud consent clause
  // fire on a project id being configured rather than a key path, disclosing a clear that will
  // never happen. This test would fail on that swap: after `gcp.project_id` alone is set, the
  // middle assertion still expects `null`.
  test("reads gcp.credentials_json_path specifically — a sibling gcp key must not affect it", async () => {
    const vault = createMockVault();
    const read = buildReadGcpKeyPath(vault);
    expect(await read()).toBeNull();
    await vault.set("gcp.project_id", "acme-prod");
    expect(await read()).toBeNull();
    await vault.set("gcp.credentials_json_path", "/keys/sa.json");
    expect(await read()).toBe("/keys/sa.json");
  });
});
