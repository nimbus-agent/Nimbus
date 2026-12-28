import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  installStarterPackFixture,
  PACK_FIXTURE,
  TOP_PACK_REFUSAL,
} from "../../test/helpers/starter-pack-fixture.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import type { ExtensionRunGrantEnv } from "../extensions/extension-run-grants.ts";
import { getRunGrant } from "../extensions/run-grant-store.ts";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import {
  idleMesh,
  type ListItem,
  listed,
  setupAutomationRpcRunGrantTests,
} from "./testing/automation-rpc.run-grant.test-helpers.ts";

const { cleanups, installed } = setupAutomationRpcRunGrantTests();

async function approve(db: Database, env: ExtensionRunGrantEnv): Promise<void> {
  await dispatchAutomationRpc({
    method: "extension.approveRun",
    params: { id: "rpc.run" },
    db,
    runGrantEnv: env,
    ownerGate: async () => true,
  });
}

describe("the extension runtime over the automation dispatcher (PR 3)", () => {
  test("[extensions] runtime off: approveRun refuses ERR_EXTENSION_RUNTIME_DISABLED without asking", async () => {
    const { db, env } = await installed();
    let asked = 0;
    const err = await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: "rpc.run" },
      db,
      runGrantEnv: env,
      extensionsRuntimeEnabled: false,
      ownerGate: async () => {
        asked += 1;
        return true;
      },
    }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/ERR_EXTENSION_RUNTIME_DISABLED/);
    expect((err as { rpcCode?: number }).rpcCode).toBe(-32602);
    expect(asked).toBe(0);
    expect(getRunGrant(db, "rpc.run")).toBeNull();
  });

  test("list and info report running when the mesh holds a live client, ready when not", async () => {
    const { db, env } = await installed();
    await approve(db, env);
    const running = { ...idleMesh(), isExtensionRunning: (id: string) => id === "rpc.run" };
    const list = (await dispatchAutomationRpc({
      method: "extension.list",
      params: {},
      db,
      mesh: running,
    })) as { value: { extensions: ListItem[] } };
    expect(list.value.extensions[0]?.runState).toBe("running");
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: "rpc.run" },
      db,
      mesh: running,
    })) as { value: { extension: { runState: string } } };
    expect(info.value.extension.runState).toBe("running");
    const idle = (await dispatchAutomationRpc({
      method: "extension.list",
      params: {},
      db,
      mesh: idleMesh(),
    })) as { value: { extensions: ListItem[] } };
    expect(idle.value.extensions[0]?.runState).toBe("ready");
  });

  test("a disabled extension the mesh still maps reports disabled, not running", async () => {
    const { db, env } = await installed();
    await approve(db, env);
    await dispatchAutomationRpc({ method: "extension.disable", params: { id: "rpc.run" }, db });
    const list = (await dispatchAutomationRpc({
      method: "extension.list",
      params: {},
      db,
      mesh: { ...idleMesh(), isExtensionRunning: () => true },
    })) as { value: { extensions: ListItem[] } };
    expect(list.value.extensions[0]?.runState).toBe("disabled");
  });

  test("extension.remove: withdraws the row, THEN stops the client and removes its sandbox leaf, THEN deletes the install dir", async () => {
    const { db, env, installPath } = await installed();
    await approve(db, env);
    const events: string[] = [];
    const state = () =>
      `row=${String(listExtensions(db).some((r) => r.id === "rpc.run"))},grant=${String(
        getRunGrant(db, "rpc.run") !== null,
      )},dir=${String(existsSync(installPath))}`;
    await dispatchAutomationRpc({
      method: "extension.remove",
      params: { id: "rpc.run" },
      db,
      mesh: {
        stopExtensionClient: async (id) => {
          events.push(`stop:${id}:${state()}`);
        },
        isExtensionRunning: () => true,
        removeExtensionSandbox: async (serviceId) => {
          events.push(`sandbox:${serviceId}:${state()}`);
        },
      },
    });
    expect(events).toEqual([
      "stop:rpc.run:row=false,grant=false,dir=true",
      "sandbox:ext_rpc_run:row=false,grant=false,dir=true",
    ]);
    expect(existsSync(installPath)).toBe(false);
  });

  test("extension.remove with no grant (revoked earlier) still removes the DERIVED service id's stages", async () => {
    const { db } = await installed();
    const events: string[] = [];
    await dispatchAutomationRpc({
      method: "extension.remove",
      params: { id: "rpc.run" },
      db,
      mesh: {
        stopExtensionClient: async (id) => {
          events.push(`stop:${id}`);
        },
        isExtensionRunning: () => false,
        removeExtensionSandbox: async (serviceId) => {
          events.push(`sandbox:${serviceId}`);
        },
      },
    });
    expect(events).toEqual(["stop:rpc.run", "sandbox:ext_rpc_run"]);
  });

  test("extension.remove deletes the ext_ health row a refused spawn recorded", async () => {
    const { db, env } = await installed();
    await approve(db, env);
    transitionHealth(db, "ext_rpc_run", {
      type: "persistent_error",
      error: "ERR_EXTENSION_RUN_TREE_CHANGED",
    });
    expect(getConnectorHealth(db, "ext_rpc_run").state).toBe("error");
    await dispatchAutomationRpc({
      method: "extension.remove",
      params: { id: "rpc.run" },
      db,
      mesh: idleMesh(),
    });
    const row = db
      .query("SELECT COUNT(*) AS c FROM sync_state WHERE connector_id = ?")
      .get("ext_rpc_run") as { c: number };
    expect(row.c).toBe(0);
    expect(getConnectorHealth(db, "ext_rpc_run").state).toBe("not_configured");
  });

  test("extension.remove deletes its pending observation files AFTER the child is stopped, and no one else's", async () => {
    const { db, env, installPath } = await installed();
    await approve(db, env);
    const obs = join(dirname(installPath), "obs");
    mkdirSync(obs, { recursive: true });
    const own = ["ext_rpc_run.1.deadbeef.0.json", "ext_rpc_run.1.deadbeef.1.42.abcd.tmp"];
    const other = "ext_rpc_run_two.1.deadbeef.0.json";
    for (const n of [...own, other]) writeFileSync(join(obs, n), "{}");
    let atStop: string[] = [];
    await dispatchAutomationRpc({
      method: "extension.remove",
      params: { id: "rpc.run" },
      db,
      observationDir: obs,
      mesh: {
        ...idleMesh(),
        stopExtensionClient: async () => {
          // A stopping wrapper writes its final window here; it must not outlive the removal.
          atStop = readdirSync(obs).sort((a, b) => (a < b ? -1 : 1));
        },
      },
    });
    expect(atStop).toEqual([...own, other].sort((a, b) => (a < b ? -1 : 1)));
    expect(readdirSync(obs)).toEqual([other]);
  });

  test("extension.remove still completes when the stop hook throws", async () => {
    const { db, env, installPath } = await installed();
    await approve(db, env);
    const out = (await dispatchAutomationRpc({
      method: "extension.remove",
      params: { id: "rpc.run" },
      db,
      mesh: {
        ...idleMesh(),
        stopExtensionClient: async () => {
          throw new Error("stop failed");
        },
      },
    })) as { value: { ok: boolean } };
    expect(out.value.ok).toBe(true);
    expect(existsSync(installPath)).toBe(false);
  });

  test("extension.disable stops the client only after the row reads disabled, and awaits it", async () => {
    const { db } = await installed();
    let stoppedWhileEnabled: boolean | undefined;
    let settled = false;
    await dispatchAutomationRpc({
      method: "extension.disable",
      params: { id: "rpc.run" },
      db,
      mesh: {
        ...idleMesh(),
        stopExtensionClient: async () => {
          stoppedWhileEnabled = listExtensions(db).find((r) => r.id === "rpc.run")?.enabled === 1;
          await Promise.resolve();
          settled = true;
        },
      },
    });
    expect(stoppedWhileEnabled).toBe(false);
    expect(settled).toBe(true);
  });
});

describe("a starter pack over the automation dispatcher", () => {
  async function packs() {
    const fx = await installStarterPackFixture("nimbus-rpc-pack-");
    cleanups.push(fx.cleanup);
    return fx;
  }

  test("extension.list and extension.info carry kind, and a pack's run state is `pack`", async () => {
    const fx = await packs();
    const items = (await listed(fx.db)) as Array<ListItem & { kind?: string }>;
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get(PACK_FIXTURE.topPack)?.kind).toBe("starter-pack");
    expect(byId.get(PACK_FIXTURE.topPack)?.runState).toBe("pack");
    expect(byId.get(PACK_FIXTURE.topPack)?.runGrant).toBeNull();
    expect(byId.get(PACK_FIXTURE.codeA)?.kind).toBe("extension");
    expect(byId.get(PACK_FIXTURE.codeA)?.runState).toBe("no_grant");
    const info = (await dispatchAutomationRpc({
      method: "extension.info",
      params: { id: PACK_FIXTURE.subPack },
      db: fx.db,
    })) as { value: { extension: { kind?: string; runState: string } } };
    expect(info.value.extension.kind).toBe("starter-pack");
    expect(info.value.extension.runState).toBe("pack");
  });

  test("extension.approveRun on a pack refuses with the member commands and never asks the owner", async () => {
    const fx = await packs();
    let asked = 0;
    const err = await dispatchAutomationRpc({
      method: "extension.approveRun",
      params: { id: PACK_FIXTURE.topPack },
      db: fx.db,
      runGrantEnv: fx.env,
      ownerGate: async () => {
        asked++;
        return true;
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { rpcCode?: number }).rpcCode).toBe(-32602);
    expect((err as Error).message).toBe(`ERR_EXTENSION_STARTER_PACK: ${TOP_PACK_REFUSAL}`);
    expect(asked).toBe(0);
    expect(getRunGrant(fx.db, PACK_FIXTURE.topPack)).toBeNull();
  });
});
