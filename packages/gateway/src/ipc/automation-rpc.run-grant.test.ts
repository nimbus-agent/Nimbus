import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setExtensionTreeDigest } from "../automation/extension-store.ts";
import { getRunGrant } from "../extensions/run-grant-store.ts";
import { computeExtensionTreeDigest } from "../extensions/tree-digest.ts";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import {
  idleMesh,
  listed,
  setupAutomationRpcRunGrantTests,
} from "./testing/automation-rpc.run-grant.test-helpers.ts";

const { installed } = setupAutomationRpcRunGrantTests();

describe("extension.approveRun / extension.revokeRun over the automation dispatcher", () => {
  test("refuses without the owner gate, and without the run-grant env", async () => {
    const { db, env } = await installed();
    await expect(
      dispatchAutomationRpc({
        method: "extension.approveRun",
        params: { id: "rpc.run" },
        db,
        runGrantEnv: env,
      }),
    ).rejects.toThrow(/requires the owner's HITL gate/);
    await expect(
      dispatchAutomationRpc({
        method: "extension.approveRun",
        params: { id: "rpc.run" },
        db,
        ownerGate: async () => true,
      }),
    ).rejects.toThrow(/not configured to resolve extension run grants/);
  });

  test("an unknown id is -32602 'Extension not found' on both methods", async () => {
    const { db, env } = await installed();
    for (const method of ["extension.approveRun", "extension.revokeRun"]) {
      const err = await dispatchAutomationRpc({
        method,
        params: { id: "nope" },
        db,
        runGrantEnv: env,
        ownerGate: async () => true,
      }).catch((e: unknown) => e);
      expect((err as { rpcCode?: number }).rpcCode, method).toBe(-32602);
      expect((err as Error).message, method).toBe("Extension not found");
    }
  });

  test("a denial is -32603 and an unsatisfiable grant -32602", async () => {
    const { db, env } = await installed();
    const denied = await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run" },
      db,
      runGrantEnv: env,
      ownerGate: async () => false,
    }).catch((e: unknown) => e);
    expect((denied as { rpcCode?: number }).rpcCode).toBe(-32603);
    expect((denied as Error).message).toMatch(/ERR_EXTENSION_RUN_NOT_APPROVED/);

    const p = await installed((root) => ({
      network: [],
      filesystem: { read: [join(root, "data")], write: [] },
    }));
    let asked = 0;
    const unsatisfiable = await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run" },
      db: p.db,
      runGrantEnv: p.env,
      ownerGate: async () => {
        asked += 1;
        return true;
      },
    }).catch((e: unknown) => e);
    expect((unsatisfiable as { rpcCode?: number }).rpcCode).toBe(-32602);
    expect((unsatisfiable as Error).message).toMatch(/ERR_EXTENSION_GRANT_PROTECTED/);
    expect(asked).toBe(0);
    expect(getRunGrant(p.db, "rpc.run")).toBeNull();
  });

  test("list and info move no_grant → ready → grant_stale → no_grant", async () => {
    const { db, env, installPath } = await installed();
    expect((await listed(db))[0]).toMatchObject({ runState: "no_grant", runGrant: null });

    await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run" },
      db,
      runGrantEnv: env,
      ownerGate: async () => true,
    });
    expect((await listed(db))[0]).toMatchObject({
      runState: "ready",
      runGrant: { serviceId: "ext_rpc_run" },
    });
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "rpc.run" },
      db,
    })) as { value: { extension: { runState: string } } };
    expect(info.value.extension.runState).toBe("ready");

    writeFileSync(join(installPath, "dist", "chunk.js"), "export const v = 2;\n");
    setExtensionTreeDigest(db, "rpc.run", computeExtensionTreeDigest(installPath));
    expect((await listed(db))[0]?.runState).toBe("grant_stale");

    const events: string[] = [];
    const revoked = (await dispatchAutomationRpc({
      method: "extension.revokeRun",
      params: { id: "rpc.run" },
      db,
      mesh: {
        ...idleMesh(),
        stopExtensionClient: async (id: string) => {
          events.push(`stop:${id}`);
        },
        removeExtensionSandbox: async (serviceId: string) => {
          events.push(`sandbox:${serviceId}`);
        },
      },
    })) as { value: { revoked: boolean } };
    expect(revoked.value.revoked).toBe(true);
    // The child is stopped FIRST, then its stages are deleted (a revoke leaves no copy behind).
    expect(events).toEqual(["stop:rpc.run", "sandbox:ext_rpc_run"]);

    // A second revoke (nothing granted) deletes nothing.
    events.length = 0;
    await dispatchAutomationRpc({
      method: "extension.revokeRun",
      params: { id: "rpc.run" },
      db,
      mesh: {
        ...idleMesh(),
        stopExtensionClient: async (id: string) => {
          events.push(`stop:${id}`);
        },
        removeExtensionSandbox: async (serviceId: string) => {
          events.push(`sandbox:${serviceId}`);
        },
      },
    });
    expect(events).toEqual([]);
    expect((await listed(db))[0]).toMatchObject({ runState: "no_grant", runGrant: null });
  });

  test("approve and revoke announce extension.stateChanged; an unchanged re-approval does not", async () => {
    const { db, env } = await installed();
    const seen: Array<{ extensionId: string; action: string; ok: boolean }> = [];
    setGatewayEventBroadcast((method, params) => {
      const p = params as {
        kind?: string;
        payload?: { extensionId: string; action: string; ok: boolean };
      };
      if (method === "gateway.event" && p.kind === "extension.stateChanged" && p.payload) {
        seen.push(p.payload);
      }
    });
    try {
      const approve = () =>
        dispatchAutomationRpc({
          method: "extension.approveRun",
          params: { id: "rpc.run" },
          db,
          runGrantEnv: env,
          ownerGate: async () => true,
        });
      await approve();
      await approve();
      await dispatchAutomationRpc({ method: "extension.revokeRun", params: { id: "rpc.run" }, db });
      expect(seen.map((s) => `${s.action}:${String(s.ok)}`)).toEqual([
        "approveRun:true",
        "revokeRun:true",
      ]);
    } finally {
      setGatewayEventBroadcast(undefined);
    }
  });

  test("extension.list reports runtimeEnabled (default true)", async () => {
    const { db } = await installed();
    const read = async (extensionsRuntimeEnabled?: boolean) =>
      (
        (await dispatchAutomationRpc({
          method: "extension.list",
          params: {},
          db,
          ...(extensionsRuntimeEnabled === undefined ? {} : { extensionsRuntimeEnabled }),
        })) as { value: { runtimeEnabled: boolean } }
      ).value.runtimeEnabled;
    expect(await read(false)).toBe(false);
    expect(await read(true)).toBe(true);
    expect(await read()).toBe(true);
  });

  test("a non-boolean modelAccess is -32602 and announces nothing", async () => {
    const { db, env } = await installed();
    const events: string[] = [];
    setGatewayEventBroadcast((method) => {
      events.push(method);
    });
    try {
      for (const modelAccess of ["yes", 1, null]) {
        const err = await dispatchAutomationRpc({
          method: "extension.approveRun",
          params: { id: "rpc.run", modelAccess },
          db,
          runGrantEnv: env,
          ownerGate: async () => true,
        }).catch((e: unknown) => e);
        expect((err as { rpcCode?: number }).rpcCode, String(modelAccess)).toBe(-32602);
        expect((err as Error).message).toBe("Invalid params: 'modelAccess' must be a boolean");
      }
      expect(events).toEqual([]);
      expect(getRunGrant(db, "rpc.run")).toBeNull();
    } finally {
      setGatewayEventBroadcast(undefined);
    }
  });

  test("modelAccess: true reaches the grant and the result", async () => {
    const { db, env } = await installed();
    const out = (await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run", modelAccess: true },
      db,
      runGrantEnv: env,
      ownerGate: async () => true,
    })) as { value: { modelAccess: boolean } };
    expect(out.value.modelAccess).toBe(true);
    expect(getRunGrant(db, "rpc.run")?.model_access).toBe(1);
  });

  test("extension.remove removes the grant", async () => {
    const { db, env } = await installed();
    await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run" },
      db,
      runGrantEnv: env,
      ownerGate: async () => true,
    });
    await dispatchAutomationRpc({ method: "extension.remove", params: { id: "rpc.run" }, db });
    expect(getRunGrant(db, "rpc.run")).toBeNull();
  });
});

describe("extension.approveRun `network` (I52)", () => {
  const declares = () => ({ network: ["a.example.com", "b.example.com:993"] });

  test("an array narrows: the prompt shows it and the grant stores it", async () => {
    const { db, env } = await installed(declares);
    const asked: Record<string, unknown>[] = [];
    const out = (await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run", network: ["B.example.com:993"] },
      db,
      runGrantEnv: env,
      ownerGate: async (a) => {
        asked.push(a.payload);
        return true;
      },
    })) as { value: { grants: { network: string[] } } };
    expect(asked[0]?.["network"]).toEqual(["b.example.com:993"]);
    expect(asked[0]?.["networkNarrowed"]).toBe(true);
    expect(out.value.grants.network).toEqual(["b.example.com:993"]);
    expect(JSON.parse(getRunGrant(db, "rpc.run")?.permissions_json ?? "{}").network).toEqual([
      "b.example.com:993",
    ]);
  });

  test('the literal "none" is no network', async () => {
    const { db, env } = await installed(declares);
    await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run", network: "none" },
      db,
      runGrantEnv: env,
      ownerGate: async () => true,
    });
    expect(JSON.parse(getRunGrant(db, "rpc.run")?.permissions_json ?? "{}").network).toEqual([]);
  });

  test('anything but an array of strings or "none" is -32602 before any prompt', async () => {
    const { db, env } = await installed(declares);
    for (const network of ["a.example.com", "", 1, true, null, {}, [1], ["a.example.com", 2]]) {
      let asked = 0;
      const err = await dispatchAutomationRpc({
        method: "extension.approveRun",
        params: { id: "rpc.run", network },
        db,
        runGrantEnv: env,
        ownerGate: async () => {
          asked += 1;
          return true;
        },
      }).catch((e: unknown) => e);
      expect((err as { rpcCode?: number }).rpcCode, JSON.stringify(network)).toBe(-32602);
      expect((err as Error).message).toMatch(/'network'/);
      expect(asked).toBe(0);
    }
    expect(getRunGrant(db, "rpc.run")).toBeNull();
  });

  test("an undeclared entry is -32602 ERR_EXTENSION_GRANT_NETWORK_UNDECLARED, no prompt", async () => {
    const { db, env } = await installed(declares);
    let asked = 0;
    const err = await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run", network: ["evil.example.com"] },
      db,
      runGrantEnv: env,
      ownerGate: async () => {
        asked += 1;
        return true;
      },
    }).catch((e: unknown) => e);
    expect((err as { rpcCode?: number }).rpcCode).toBe(-32602);
    expect((err as Error).message).toMatch(/ERR_EXTENSION_GRANT_NETWORK_UNDECLARED/);
    expect(asked).toBe(0);
  });
});
