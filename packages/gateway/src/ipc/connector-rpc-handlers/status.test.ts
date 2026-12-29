import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import {
  handleConnectorHealthHistory,
  handleConnectorListStatus,
  handleConnectorStatus,
  withConfiguredInstance,
} from "./status.ts";

let fixture: RpcFixture;

beforeEach(() => {
  fixture = createRpcFixture();
});

afterEach(() => {
  fixture.cleanup();
});

function buildCtx(rec: Record<string, unknown> | undefined): ConnectorRpcHandlerContext {
  return {
    rec,
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
    notify: fixture.notify,
  };
}

function registerConnector(id: string): void {
  fixture.localIndex.ensureConnectorSchedulerRegistration(id, 60_000, 1_700_000_000_000);
}

function seedHistory(id: string, count: number): void {
  for (let i = 0; i < count; i++) {
    transitionHealth(fixture.db, id, { type: "sync_success" });
  }
}

function seedTelemetry(service: string, count: number): void {
  for (let i = 0; i < count; i++) {
    fixture.db.run(
      `INSERT INTO sync_telemetry
       (service, started_at, duration_ms, items_upserted, items_deleted, bytes_transferred, had_more, error_msg)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [service, 1_700_000_000_000 + i, 100, i, 0, null, 0, null],
    );
  }
}

describe("handleConnectorListStatus", () => {
  test("no filter returns all rows", () => {
    registerConnector("github");
    registerConnector("slack");
    const r = handleConnectorListStatus(buildCtx({}));
    expect(r.kind).toBe("hit");
    const list = r.value as Array<{ serviceId: string }>;
    expect(list.map((x) => x.serviceId).sort((a, b) => a.localeCompare(b))).toEqual([
      "github",
      "slack",
    ]);
  });

  test("undefined rec returns all rows", () => {
    registerConnector("github");
    const r = handleConnectorListStatus(buildCtx(undefined));
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(1);
  });

  test("empty-string serviceId filter is treated as no filter", () => {
    registerConnector("github");
    registerConnector("slack");
    const r = handleConnectorListStatus(buildCtx({ serviceId: "" }));
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(2);
  });

  test("non-string serviceId is treated as no filter", () => {
    registerConnector("github");
    const r = handleConnectorListStatus(buildCtx({ serviceId: 42 }));
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(1);
  });

  test("valid serviceId filter returns subset", () => {
    registerConnector("github");
    registerConnector("slack");
    const r = handleConnectorListStatus(buildCtx({ serviceId: "github" }));
    expect(r.kind).toBe("hit");
    const list = r.value as Array<{ serviceId: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]?.serviceId).toBe("github");
  });

  test("unknown serviceId filter throws -32602", () => {
    registerConnector("github");
    try {
      handleConnectorListStatus(buildCtx({ serviceId: "::::invalid::::" }));
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(ConnectorRpcError);
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
      expect((e as ConnectorRpcError).message).toContain("Invalid serviceId filter");
    }
  });
});

describe("handleConnectorStatus", () => {
  test("known serviceId without stats returns the row only", () => {
    registerConnector("github");
    const r = handleConnectorStatus(buildCtx({ serviceId: "github" }));
    expect(r.kind).toBe("hit");
    const v = r.value as { serviceId: string; telemetry?: unknown };
    expect(v.serviceId).toBe("github");
    expect(v.telemetry).toBeUndefined();
  });

  test("includeStats: true attaches telemetry", () => {
    registerConnector("github");
    seedTelemetry("github", 3);
    const r = handleConnectorStatus(buildCtx({ serviceId: "github", includeStats: true }));
    expect(r.kind).toBe("hit");
    const v = r.value as { serviceId: string; telemetry: unknown[] };
    expect(v.telemetry).toHaveLength(3);
  });

  test("telemetry rows carry items_dropped as itemsDropped (0 for a row written without it)", () => {
    registerConnector("github");
    seedTelemetry("github", 1);
    fixture.db.run(
      `INSERT INTO sync_telemetry
       (service, started_at, duration_ms, items_upserted, items_deleted, bytes_transferred, had_more, error_msg, items_dropped)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["github", 1_800_000_000_000, 100, 2, 0, null, 0, null, 4],
    );
    const r = handleConnectorStatus(buildCtx({ serviceId: "github", includeStats: true }));
    const v = r.value as { telemetry: Array<{ itemsDropped: number }> };
    expect(v.telemetry.map((t) => t.itemsDropped)).toEqual([4, 0]);
  });

  test("stats: true alias attaches telemetry", () => {
    registerConnector("github");
    seedTelemetry("github", 1);
    const r = handleConnectorStatus(buildCtx({ serviceId: "github", stats: true }));
    expect(r.kind).toBe("hit");
    const v = r.value as { telemetry: unknown[] };
    expect(v.telemetry).toHaveLength(1);
  });

  test("unknown serviceId throws -32602", () => {
    try {
      handleConnectorStatus(buildCtx({ serviceId: "github" }));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
      expect((e as ConnectorRpcError).message).toContain("Unknown connector");
    }
  });

  test("missing serviceId throws -32602", () => {
    try {
      handleConnectorStatus(buildCtx({}));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
      expect((e as ConnectorRpcError).message).toContain("Missing serviceId");
    }
  });
});

describe("handleConnectorHealthHistory", () => {
  test("default limit (100) returns all history rows newest first", () => {
    registerConnector("github");
    seedHistory("github", 3);
    const r = handleConnectorHealthHistory(buildCtx({ service: "github" }));
    expect(r.kind).toBe("hit");
    const list = r.value as Array<{
      id: number;
      connectorId: string;
      toState: string;
      occurredAtMs: number;
    }>;
    expect(list).toHaveLength(3);
    expect(list[0]?.connectorId).toBe("github");
    expect(list[0]?.toState).toBe("healthy");
    expect(typeof list[0]?.occurredAtMs).toBe("number");
  });

  test("answers for every source `connector list` shows, and for no other name", () => {
    for (const service of ["filesystem", "obsidian", "openapi", "blame", "mcp_mine"]) {
      const r = handleConnectorHealthHistory(buildCtx({ service }));
      expect(r.kind === "hit" && r.value).toEqual([]);
    }
    expect(() => handleConnectorHealthHistory(buildCtx({ service: "nosuch" }))).toThrow(
      "Invalid or unknown service",
    );
  });

  // `seeded` is how many history rows exist; `returned` is how many the clamped limit yields —
  // so the 99_999 row proves the 500 ceiling by returning everything seeded, not the raw limit.
  test.each([
    ["custom limit is honored", 5, 2, 2],
    ["limit < 1 is clamped to 1", 3, 0, 1],
    ["limit > 500 is clamped to 500", 2, 99_999, 2],
    ["limit float is floored", 4, 2.9, 2],
  ])("%s", (_label, seeded, limit, returned) => {
    registerConnector("github");
    seedHistory("github", seeded);
    const r = handleConnectorHealthHistory(buildCtx({ service: "github", limit }));
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(returned);
  });

  test("non-finite limit is ignored (default 100)", () => {
    registerConnector("github");
    seedHistory("github", 3);
    const r = handleConnectorHealthHistory(
      buildCtx({ service: "github", limit: Number.POSITIVE_INFINITY }),
    );
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(3);
  });

  test("non-number limit is ignored (default 100)", () => {
    registerConnector("github");
    seedHistory("github", 3);
    const r = handleConnectorHealthHistory(buildCtx({ service: "github", limit: "many" }));
    expect(r.kind).toBe("hit");
    expect(r.value as unknown[]).toHaveLength(3);
  });

  test("missing service throws -32602", () => {
    try {
      handleConnectorHealthHistory(buildCtx({}));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
    }
  });

  test("invalid service id throws -32602", () => {
    try {
      handleConnectorHealthHistory(buildCtx({ service: "::::invalid::::" }));
      throw new Error("expected throw");
    } catch (e) {
      expect((e as ConnectorRpcError).rpcCode).toBe(-32602);
    }
  });
});

describe("withConfiguredInstance", () => {
  const PAT = "ghp_SENTINEL_status_token";

  async function statusFor(serviceId: string): Promise<Record<string, unknown>> {
    registerConnector(serviceId);
    const ctx = buildCtx({ serviceId });
    const hit = await withConfiguredInstance(ctx, handleConnectorStatus(ctx));
    return hit.value as Record<string, unknown>;
  }

  test("status github shows the GHES host (host only, never the URL or the PAT)", async () => {
    await fixture.vault.set("github.pat", PAT);
    await fixture.vault.set("github.api_base", "https://ghe.example.com:8443/api/v3");
    const v = await statusFor("github");
    expect(v["instance"]).toBe("ghe.example.com:8443");
    expect(JSON.stringify(v)).not.toContain("/api/v3");
    expect(JSON.stringify(v)).not.toContain(PAT);
  });

  test("status github shows nothing extra without a base", async () => {
    await fixture.vault.set("github.pat", PAT);
    expect("instance" in (await statusFor("github"))).toBe(false);
  });

  test("a stored base that no longer validates shows no instance (never a raw value)", async () => {
    await fixture.vault.set("github.api_base", "http://ghe.secret.example");
    const v = await statusFor("github");
    expect("instance" in v).toBe(false);
    expect(JSON.stringify(v)).not.toContain("secret");
  });

  test("github_actions shares the instance; another service never gets one", async () => {
    await fixture.vault.set("github.api_base", "https://ghe.example.com/api/v3");
    expect((await statusFor("github_actions"))["instance"]).toBe("ghe.example.com");
    expect("instance" in (await statusFor("slack"))).toBe(false);
  });
});

describe("the progress of a running sync", () => {
  const progress = { phase: "queued", queuedBehind: 2 };
  const running = {
    progress: () => new Map([["github", progress]]),
  } as unknown as ConnectorRpcHandlerContext["syncScheduler"];

  test("connector.status and connector.listStatus carry it for the service that runs", () => {
    registerConnector("github");
    registerConnector("slack");
    const one = handleConnectorStatus({
      ...buildCtx({ serviceId: "github" }),
      syncScheduler: running,
    });
    expect(one.value).toMatchObject({ serviceId: "github", progress });
    const all = handleConnectorListStatus({ ...buildCtx(undefined), syncScheduler: running });
    const rows = all.value as { serviceId: string; progress?: unknown }[];
    expect(rows.map((r) => [r.serviceId, r.progress])).toEqual([
      ["github", progress],
      ["slack", undefined],
    ]);
  });
});
