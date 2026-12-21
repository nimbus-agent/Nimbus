/**
 * `nimbus connector auth iac --enable` stored the flag, but the iac tools stayed missing until the
 * gateway restarted: iac runs inside the phase 3 bundle, one MCP client built from the Vault when it
 * starts and kept alive by every use. A successful `connector.auth` for a bundle service now retires
 * the bundle, so its next use rebuilds it from what the Vault holds now.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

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
  restarts: () => number;
} {
  let n = 0;
  const connectorMesh = {
    restartPhase3Bundle: () => {
      n += 1;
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
    restarts: () => n,
  };
}

describe("connector.auth retires the phase 3 bundle for its own services", () => {
  test("enabling iac retires the running bundle", async () => {
    const { ctx, restarts } = ctxFor({ service: "iac", iacOptIn: true });
    await authenticateConnector(ctx);
    expect(restarts()).toBe(1);
  });

  test("a refused enable retires nothing", async () => {
    const { ctx, restarts } = ctxFor({ service: "iac" });
    await expect(authenticateConnector(ctx)).rejects.toThrow(/opt-in/);
    expect(restarts()).toBe(0);
  });

  test("a service on its own slot does not retire the bundle", async () => {
    const { ctx, restarts } = ctxFor({ service: "circleci", token: "t" });
    await authenticateConnector(ctx);
    expect(restarts()).toBe(0);
  });

  test("a bundle service missing from the listing table (grafana) retires it too", async () => {
    const { ctx, restarts } = ctxFor({
      service: "grafana",
      url: "https://grafana.example",
      token: "t",
    });
    await authenticateConnector(ctx);
    expect(restarts()).toBe(1);
  });

  test("a call naming the service as serviceId retires it as service does", async () => {
    const { ctx, restarts } = ctxFor({ serviceId: "iac", iacOptIn: true });
    await authenticateConnector(ctx);
    expect(restarts()).toBe(1);
  });

  test("another bundle service retires it too", async () => {
    const { ctx, restarts } = ctxFor({ service: "aws", awsProfile: "default" });
    await authenticateConnector(ctx);
    expect(restarts()).toBe(1);
  });
});
