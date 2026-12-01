import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  DEFAULT_DEPLOY_ENVIRONMENTS,
  DEFAULT_EXCLUDE_PR_LABELS,
  DEFAULT_INCIDENT_WINDOW_MINUTES,
  NO_INCIDENT_BINDINGS,
} from "../metrics/dora-config.ts";
import { projectDeclaredServices } from "../servicecatalog/declared-projection.ts";
import { recordRepoFiles } from "../servicecatalog/repo-file-store.ts";
import { dispatchServicesRpc, type ServicesListResult, ServicesRpcError } from "./services-rpc.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seed(): Database {
  const db = createMemoryIndexDb();
  dbs.push(db);
  projectDeclaredServices(
    db,
    ["pay", "web", "ops"].map((serviceId) => ({
      serviceId,
      repos: [{ provider: "github" as const, providerId: `acme/${serviceId}` }],
      pagerdutyServices: [],
      deployWorkflowPattern: /^[Dd]eploy/,
      incidentWindowMinutes: DEFAULT_INCIDENT_WINDOW_MINUTES,
      excludePrLabels: DEFAULT_EXCLUDE_PR_LABELS,
      deployEnvironments: DEFAULT_DEPLOY_ENVIRONMENTS,
      severityP1Aliases: [],
      ...NO_INCIDENT_BINDINGS,
    })),
    1,
  );
  const found = (path: string, content: string) => ({
    path,
    status: "found" as const,
    content,
    sizeBytes: content.length,
    detail: null,
    fetchedAt: 1,
  });
  recordRepoFiles(db, "github:acme/pay", [found("CODEOWNERS", "* @acme/payments\n")]);
  recordRepoFiles(db, "github:acme/web", [found("CODEOWNERS", "/docs/ @acme/docs\n")]);
  return db;
}

async function call(db: Database, method: string, params?: unknown): Promise<unknown> {
  const out = await dispatchServicesRpc(method, params, { db });
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

async function rejects(db: Database, method: string, params: unknown): Promise<ServicesRpcError> {
  try {
    await call(db, method, params);
  } catch (e) {
    if (e instanceof ServicesRpcError) return e;
    throw e;
  }
  throw new Error("expected a ServicesRpcError");
}

describe("services.list", () => {
  test("lists every service with matched and not-fetched counts", async () => {
    const r = (await call(seed(), "services.list")) as ServicesListResult;
    expect(r.services.map((s) => s.id)).toEqual(["ops", "pay", "web"]);
    expect(r.matched).toBe(3);
    expect(r.notFetched).toBe(1);
  });

  test("filters pass through and matched counts before the limit", async () => {
    const db = seed();
    const owned = (await call(db, "services.list", {
      ownedBy: "@acme/payments",
    })) as ServicesListResult;
    expect(owned.services.map((s) => s.id)).toEqual(["pay"]);
    const bySource = (await call(db, "services.list", {
      source: "CODEOWNERS",
    })) as ServicesListResult;
    expect(bySource.services.map((s) => s.id)).toEqual(["pay"]);
    const declared = (await call(db, "services.list", { declared: false })) as ServicesListResult;
    expect(declared.matched).toBe(0);
    const cut = (await call(db, "services.list", { limit: 2 })) as ServicesListResult;
    expect(cut.services).toHaveLength(2);
    expect(cut.matched).toBe(3);
  });

  test("bad params are -32602", async () => {
    const db = seed();
    for (const params of [
      [],
      "x",
      { nope: 1 },
      { ownedBy: "" },
      { ownedBy: 3 },
      { declared: "yes" },
      { source: "backstage" },
      { limit: 0 },
      { limit: 1001 },
      { limit: 1.5 },
    ]) {
      expect((await rejects(db, "services.list", params)).rpcCode).toBe(-32602);
    }
  });
});

describe("services.show", () => {
  test("returns the service, or null for an unknown id", async () => {
    const db = seed();
    const found = (await call(db, "services.show", { id: "pay" })) as {
      service: { id: string; owners: unknown };
    };
    expect(found.service.id).toBe("pay");
    expect(found.service.owners).toEqual([{ value: "@acme/payments", source: "CODEOWNERS" }]);
    expect(await call(db, "services.show", { id: "nope" })).toEqual({ service: null });
  });

  test("an id is required and must be text", async () => {
    const db = seed();
    for (const params of [undefined, {}, { id: "" }, { id: 4 }, { id: "pay", x: 1 }]) {
      expect((await rejects(db, "services.show", params)).rpcCode).toBe(-32602);
    }
  });
});

test("other methods miss", async () => {
  expect((await dispatchServicesRpc("services.nope", {}, { db: seed() })).kind).toBe("miss");
});
