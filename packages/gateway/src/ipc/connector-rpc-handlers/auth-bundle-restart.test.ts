/**
 * `nimbus connector auth iac --enable` stored the flag, but the iac tools stayed missing until the
 * gateway restarted: iac runs inside the phase 3 bundle, one MCP client built from the Vault when it
 * starts and kept alive by every use. A successful `connector.auth` for a bundle service now retires
 * the bundle, so its next use rebuilds it from what the Vault holds now.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../../index/local-index.ts";
import { SyncScheduler } from "../../sync/scheduler.ts";
import { loadSchedulerState } from "../../sync/scheduler-store.ts";
import { okSyncable, testContext } from "../../sync/testing/scheduler.test-helpers.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";
import { reinstateConnectorSync } from "./companions.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove } from "./removal.ts";

let db: Database;
let localIndex: LocalIndex;
let vault: NimbusVault;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
  vault = createMockVault();
});

afterEach(() => {
  db.close();
});

function ctxFor(rec: Record<string, unknown>): {
  ctx: ConnectorRpcHandlerContext;
  restarts: () => string[][];
} {
  const stops: string[][] = [];
  const connectorMesh = {
    restartServices: (ids: string[]) => {
      stops.push(ids);
    },
  } as unknown as ConnectorRpcHandlerContext["connectorMesh"];
  return {
    ctx: {
      rec,
      vault,
      localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh,
    },
    restarts: () => stops,
  };
}

describe("connector.auth retires the process of the service it signed in to", () => {
  test("enabling iac retires the running bundle", async () => {
    const { ctx, restarts } = ctxFor({ service: "iac", iacOptIn: true });
    await authenticateConnector(ctx);
    expect(restarts()).toEqual([["iac"]]);
  });

  test("a refused enable retires nothing", async () => {
    const { ctx, restarts } = ctxFor({ service: "iac" });
    await expect(authenticateConnector(ctx)).rejects.toThrow(/opt-in/);
    expect(restarts()).toEqual([]);
  });

  test("a service on its own slot is retired too", async () => {
    const { ctx, restarts } = ctxFor({ service: "circleci", token: "t" });
    await authenticateConnector(ctx);
    expect(restarts()).toEqual([["circleci"]]);
  });

  test("a bundle service missing from the listing table (grafana) retires it too", async () => {
    const { ctx, restarts } = ctxFor({
      service: "grafana",
      url: "https://grafana.example",
      token: "t",
    });
    await authenticateConnector(ctx);
    expect(restarts()).toEqual([["grafana"]]);
  });

  test("a call naming the service as serviceId retires it as service does", async () => {
    const { ctx, restarts } = ctxFor({ serviceId: "iac", iacOptIn: true });
    await authenticateConnector(ctx);
    expect(restarts()).toEqual([["iac"]]);
  });

  test("another bundle service retires it too", async () => {
    const { ctx, restarts } = ctxFor({ service: "aws", awsProfile: "default" });
    await authenticateConnector(ctx);
    expect(restarts()).toHaveLength(1);
    expect(restarts()[0]).toContain("aws");
  });
});

describe("a source that was removed and is connected again", () => {
  test("syncs without a restart, its companion syncs too; one nobody removed is not touched", async () => {
    const sched = new SyncScheduler({ ...testContext(db), vault });
    const ran: string[] = [];
    for (const id of ["jenkins", "jenkins_billing", "circleci"]) {
      sched.register({
        ...okSyncable(id),
        sync: async () => {
          ran.push(id);
          return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
        },
      });
    }
    const base = { ...ctxFor({ service: "circleci", token: "t" }).ctx, syncScheduler: sched };
    await handleConnectorRemove({ ...base, rec: { serviceId: "circleci" } });
    await handleConnectorRemove({ ...base, rec: { serviceId: "jenkins" } });
    expect(sched.syncableFor("circleci")).toBeUndefined();

    await authenticateConnector(base);
    expect(sched.syncableFor("jenkins")).toBeUndefined();
    reinstateConnectorSync(sched, "jenkins");
    expect(sched.syncableFor("jenkins")?.serviceId).toBe("jenkins");
    expect(sched.syncableFor("jenkins_billing")?.serviceId).toBe("jenkins_billing");
    sched.start();
    await sched.forceSync("circleci");
    await sched.stop();
    expect(ran).toContain("circleci");
  });

  test("a run from before the removal records nothing, also when the source is back before it ends", async () => {
    const sched = new SyncScheduler({ ...testContext(db), vault });
    await vault.set("circleci.api_token", "t");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    sched.register({
      ...okSyncable("circleci"),
      sync: async () => {
        started.resolve();
        await finish.promise;
        return { cursor: "old", itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
    sched.start();
    await started.promise;
    sched.unregister("circleci");
    sched.reinstate("circleci");
    finish.resolve();
    await sched.stop();
    expect(loadSchedulerState(db, "circleci")?.cursor ?? null).toBeNull();
  });
});
