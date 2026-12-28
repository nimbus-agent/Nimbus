import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_INCIDENT_CONFIG } from "../config/incident-toml.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import {
  configMap,
  resolverFor,
  serviceConfig,
  T0,
} from "../incident/__fixtures__/index-writers.ts";
import {
  writePagerdutyIncident,
  writeSentryIssue,
} from "../incident/__fixtures__/trigger-writers.ts";
import { createIncidentEngine, type IncidentEngine } from "../incident/incident-engine.ts";
import * as store from "../incident/incident-store.ts";
import { dispatchIncidentRpc, type IncidentRpcCtx } from "./incident-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import {
  call,
  cfg,
  type ListOut,
  NOW,
  resolver,
  rpcError,
} from "./testing/incident-rpc.test-helpers.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function setup(): { db: Database; engine: IncidentEngine; calls: string[] } {
  const db = createMemoryIndexDb();
  dbs.push(db);
  const calls: string[] = [];
  const real = createIncidentEngine({
    db,
    now: () => NOW,
    emit: () => {},
    loadServiceConfigs: () => configMap(cfg),
    readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
    demo: false,
    logger: { warn: () => {} },
  });
  const engine: IncidentEngine = {
    ...real,
    assembleNow: (id) => {
      calls.push(id);
      return real.assembleNow(id);
    },
  };
  return { db, engine, calls };
}

describe("Phase 10 IC4: incident.timeline and the cascade", () => {
  const dep = (): ReadonlyMap<string, readonly string[]> =>
    new Map([
      ["payment-service", ["db"]],
      ["db", []],
    ]);

  async function twoRecords(s: ReturnType<typeof setup>): Promise<{ a: string; b: string }> {
    const dbCfg = serviceConfig({
      serviceId: "db",
      pagerdutyServices: ["PSVC_DB"],
      jsmAlertTags: [],
      sentryProjects: [],
      dataModels: [],
    });
    const r2 = resolverFor(cfg, dbCfg);
    const a = writePagerdutyIncident(
      s.db,
      { id: "CA", openedAtMs: NOW - 20 * 60_000, priority: "P1" },
      r2,
    );
    const b = writePagerdutyIncident(
      s.db,
      { id: "CB", openedAtMs: NOW - 15 * 60_000, priority: "P1", pagerdutyServiceId: "PSVC_DB" },
      r2,
    );
    const engine = createIncidentEngine({
      db: s.db,
      now: () => NOW,
      emit: () => {},
      loadServiceConfigs: () => configMap(cfg, dbCfg),
      readConfig: () => ({ incident: DEFAULT_INCIDENT_CONFIG, pagerdutyP1Aliases: [] }),
      demo: false,
      logger: { warn: () => {} },
    });
    await engine.assembleNow(a);
    await engine.assembleNow(b);
    return { a, b };
  }

  test("timeline: params are validated and an unknown id or version is a typed error", async () => {
    const s = setup();
    const { a } = await twoRecords(s);
    for (const p of [
      {},
      { id: "" },
      { id: a, version: 0 },
      { id: a, version: 1.5 },
      { id: a, extra: 1 },
    ]) {
      expect((await rpcError(call(s, "incident.timeline", p))).rpcCode).toBe(-32602);
    }
    expect(
      (await rpcError(call(s, "incident.timeline", { id: "nothing:here" }))).message,
    ).toContain("ERR_INCIDENT_NOT_FOUND");
    expect((await rpcError(call(s, "incident.timeline", { id: a, version: 9 }))).message).toContain(
      "ERR_INCIDENT_VERSION_NOT_FOUND",
    );
    const ok = (await call(s, "incident.timeline", { id: a })) as {
      events: { kind: string }[];
      version: number;
    };
    expect(ok.events.map((e) => e.kind)).toContain("opened");
    expect(ok.version).toBe(1);
  });

  test("get answers the live cascade of a record, and null for a record alone", async () => {
    const s = setup();
    const { a, b } = await twoRecords(s);
    const got = (await call(s, "incident.get", { id: a }, "cli", dep)) as {
      record: {
        cascade: { status: string; role: string; rootRecordId: string; markdown: string } | null;
      };
    };
    expect(got.record.cascade?.status).toBe("ok");
    expect(got.record.cascade?.role).toBe("downstream");
    expect(got.record.cascade?.markdown).toContain("## Cascade");
    const bId = (await call(s, "incident.list", {})) as ListOut;
    expect(bId.records.map((r) => r.triggerItemId)).toContain(b);
    // no depends_on declared: still a cluster, ranked by time and labelled so
    const none = (await call(s, "incident.get", { id: a })) as {
      record: { cascade: { markdown: string } };
    };
    expect(none.record.cascade.markdown).toContain("no depends_on is declared");
    // closed records are not part of a cascade
    s.db.run("UPDATE incident_record SET status = 'closed'");
    const alone = (await call(s, "incident.get", { id: a })) as { record: { cascade: unknown } };
    expect(alone.record.cascade).toBeNull();
  });

  test("get degrades to cascade unavailable when the depends_on read throws; list { cascade: true } returns groups", async () => {
    const s = setup();
    const { a } = await twoRecords(s);
    const bad = (await call(s, "incident.get", { id: a }, "cli", () => {
      throw new Error("x");
    })) as { record: { cascade: { status: string } } };
    expect(bad.record.cascade).toEqual({ status: "unavailable" });
    const listed = (await call(s, "incident.list", { cascade: true }, "cli", dep)) as ListOut & {
      groups: unknown[];
    };
    expect(listed.groups).toHaveLength(1);
    expect((await call(s, "incident.list", {})) as object).not.toHaveProperty("groups");
    expect((await rpcError(call(s, "incident.list", { cascade: "yes" }))).rpcCode).toBe(-32602);
  });
});

describe("Phase 10 IC9a: incident.investigate", () => {
  type InvOut = {
    investigation: {
      recordId: string;
      sentry: { status: string; rows: { itemId: string }[] };
    };
    markdown: string;
  };

  async function inv(
    s: ReturnType<typeof setup>,
    params: unknown,
    over: { serviceConfigs?: IncidentRpcCtx["serviceConfigs"]; kind?: ClientKind } = {},
  ): Promise<InvOut> {
    const out = await dispatchIncidentRpc(
      "incident.investigate",
      params,
      {
        db: s.db,
        engine: s.engine,
        dependsOn: () => new Map(),
        now: () => NOW,
        ...(over.serviceConfigs === undefined ? {} : { serviceConfigs: over.serviceConfigs }),
      },
      { kind: over.kind ?? "cli" },
    );
    if (out.kind === "miss") throw new Error("miss");
    return out.value as InvOut;
  }

  test("investigates a stored record by record id, with the markdown and Sentry rows", async () => {
    const s = setup();
    const item = writePagerdutyIncident(
      s.db,
      { id: "I1", openedAtMs: T0, priority: "P1" },
      resolver,
    );
    writeSentryIssue(s.db, { id: "S1", firstSeenMs: T0, lastSeenMs: T0 + 1 });
    await s.engine.assembleNow(item);
    const id = store.getByTriggerItem(s.db, item)?.id ?? "";
    const out = await inv(s, { id }, { serviceConfigs: () => configMap(cfg) });
    expect(out.investigation.recordId).toBe(id);
    expect(out.investigation.sentry.rows.map((r) => r.itemId)).toEqual(["sentry:S1"]);
    expect(out.markdown).toContain("## Sentry error issues");
    expect(out.markdown.trimEnd().endsWith("sync_state")).toBe(false);
  });

  test("a trigger item with no record is assembled first", async () => {
    const s = setup();
    const item = writePagerdutyIncident(
      s.db,
      { id: "I2", openedAtMs: T0, priority: "P1" },
      resolver,
    );
    expect(store.getByTriggerItem(s.db, item)).toBeNull();
    const out = await inv(s, { id: item }, { serviceConfigs: () => configMap(cfg) });
    expect(s.calls).toEqual([item]);
    expect(out.investigation.recordId).toBe(store.getByTriggerItem(s.db, item)?.id ?? "x");
  });

  test("unreadable or absent service configs degrade to a gap, not an error", async () => {
    const s = setup();
    const item = writePagerdutyIncident(
      s.db,
      { id: "I3", openedAtMs: T0, priority: "P1" },
      resolver,
    );
    await s.engine.assembleNow(item);
    const none = await inv(s, { id: item });
    expect(none.investigation.sentry.status).toBe("no_config");
    const bad = await inv(
      s,
      { id: item },
      {
        serviceConfigs: () => {
          throw new Error("malformed block");
        },
      },
    );
    expect(bad.investigation.sentry.status).toBe("no_config");
  });

  test("params and ids are validated with typed errors", async () => {
    const s = setup();
    for (const bad of [undefined, {}, { id: "" }, { id: 5 }, { id: "a", extra: 1 }, "x"]) {
      expect((await rpcError(inv(s, bad))).rpcCode).toBe(-32602);
    }
    expect((await rpcError(inv(s, { id: "nothing:here" }))).message).toContain(
      "ERR_INCIDENT_NOT_FOUND",
    );
    s.db.run(
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('github:1','github','issue','1','t',1,1)",
    );
    expect((await rpcError(inv(s, { id: "github:1" }))).message).toContain(
      "ERR_INCIDENT_NOT_A_TRIGGER",
    );
  });
});
