import { describe, expect, test } from "bun:test";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

describe("watcher.listCandidateRelations", () => {
  test("returns the three logical kinds with underlying relation types", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.listCandidateRelations",
      params: {},
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    const value = out.value as {
      relations: Array<{ relation: string; underlyingRelationTypes: string[] }>;
    };
    const kinds = value.relations.map((r) => r.relation).sort((a, b) => a.localeCompare(b));
    expect(kinds).toEqual(["downstream_of", "owned_by", "upstream_of"]);
    for (const r of value.relations) {
      expect(r.underlyingRelationTypes.length).toBeGreaterThan(0);
    }
  });
});

describe("watcher.validateCondition", () => {
  test("returns matchCount = 0 when graph has no edges", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.validateCondition",
      params: {
        graphPredicateJson: JSON.stringify({
          relation: "owned_by",
          target: { type: "person", externalId: "gh:unknown" },
        }),
        sinceMs: 0,
      },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    expect((out.value as { matchCount: number }).matchCount).toBe(0);
  });

  test("counts items matching the predicate within the since window", async () => {
    const db = seededDb();
    const t0 = 1_700_000_000_000;
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('i1', 'github', 'pr', 'pr-1', 'feature', ?, ?)`,
      [t0 + 1000, t0 + 1000],
    );
    const personId = upsertGraphEntity<string>(db, {
      type: "person",
      externalId: "gh:7",
      label: "Dev",
      service: "github",
    });
    const prId = upsertGraphEntity(db, {
      type: "pr",
      externalId: "i1",
      label: "feature",
      service: "github",
    });
    upsertGraphRelation(db, personId, prId, "authored", t0);

    const out = await dispatchAutomationRpc({
      method: "watcher.validateCondition",
      params: {
        graphPredicateJson: JSON.stringify({
          relation: "owned_by",
          target: { type: "person", externalId: "gh:7" },
        }),
        sinceMs: t0,
      },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    expect((out.value as { matchCount: number }).matchCount).toBe(1);
  });

  test("counts only what the named condition looks at, and refuses one it does not know", async () => {
    const db = seededDb();
    const at = 1_700_000_000_000;
    for (const [externalId, type] of [
      ["INC-1", "incident"],
      ["INC-2", "incident"],
      ["CFR-1", "error_issue"],
    ] as const) {
      const email = "dana@example.com";
      const metadata = { assignee_emails: [email], assignedTo: { type: "user", email } };
      const row = { service: "pagerduty", type, externalId, title: externalId, metadata };
      upsertIndexedItemForSync({ db, depth: "full" }, { ...row, modifiedAt: at, syncedAt: at });
    }
    const dana = resolvePersonForSync(db, { canonicalEmail: "dana@example.com" });
    const target = { type: "person", externalId: dana };
    const count = async (conditionType?: string) => {
      const params = {
        graphPredicateJson: JSON.stringify({ relation: "owned_by", target }),
        sinceMs: 0,
        ...(conditionType === undefined ? {} : { conditionType }),
      };
      const out = await dispatchAutomationRpc({ method: "watcher.validateCondition", params, db });
      return out.kind === "hit" ? out.value : out;
    };

    expect(await count("incident_opened")).toEqual({ matchCount: 2 });
    expect(await count("alert_fired")).toEqual({ matchCount: 0 });
    // An older desktop app does not say for which condition it asks.
    expect(await count()).toEqual({ matchCount: 3 });
    await expect(count("no_such_condition")).rejects.toThrow(
      'Unsupported conditionType "no_such_condition"',
    );
  });

  test("rejects malformed graphPredicateJson with RPC error -32602", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.validateCondition",
        params: { graphPredicateJson: "not-json", sinceMs: 0 },
        db,
      }),
    ).rejects.toThrow(/graph_predicate_json|JSON|relation/i);
  });

  test("does not leak item content in the response (matchCount only)", async () => {
    const db = seededDb();
    db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at)
       VALUES ('i1', 'github', 'pr', 'pr-1', 'SECRET_TOKEN_xyz', ?, ?)`,
      [1_700_001_000_000, 1_700_001_000_000],
    );
    const personId = upsertGraphEntity<string>(db, {
      type: "person",
      externalId: "gh:1",
      label: "x",
      service: "github",
    });
    const prId = upsertGraphEntity(db, {
      type: "pr",
      externalId: "i1",
      label: "SECRET_TOKEN_xyz",
      service: "github",
    });
    upsertGraphRelation(db, personId, prId, "authored", 1_700_000_000_000);
    const out = await dispatchAutomationRpc({
      method: "watcher.validateCondition",
      params: {
        graphPredicateJson: JSON.stringify({
          relation: "owned_by",
          target: { type: "person", externalId: "gh:1" },
        }),
        sinceMs: 1_700_000_000_000,
      },
      db,
    });
    expect(out.kind).toBe("hit");
    const json = JSON.stringify(out.kind === "hit" ? out.value : {});
    expect(json).not.toContain("SECRET_TOKEN_xyz");
  });
});

describe("watcher.listHistory", () => {
  test("returns fires newest-first", async () => {
    const db = seededDb();
    db.run(
      `INSERT INTO watcher (id, name, enabled, condition_type, condition_json, action_type, action_json, created_at)
       VALUES ('w1', 'x', 1, 'schedule', '{}', 'notify', '{}', 0)`,
    );
    db.run(
      `INSERT INTO watcher_event (watcher_id, fired_at, condition_snapshot, action_result)
       VALUES ('w1', 10, '{"a":1}', '{"ok":true}'), ('w1', 20, '{"a":2}', '{"ok":true}')`,
    );
    const out = await dispatchAutomationRpc({
      method: "watcher.listHistory",
      params: { watcherId: "w1", limit: 5 },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    const value = out.value as { events: Array<{ firedAt: number }> };
    expect(value.events).toHaveLength(2);
    expect(value.events[0]?.firedAt).toBe(20);
  });

  test("rejects missing watcherId", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.listHistory",
        params: { limit: 5 },
        db,
      }),
    ).rejects.toThrow(AutomationRpcError);
  });
});

describe("dispatchAutomationRpc — dispatcher behavior", () => {
  test("returns kind:miss for unknown method", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.nonexistent",
      params: {},
      db,
    });
    expect(out.kind).toBe("miss");
  });

  test("AutomationRpcError carries rpcCode and message", async () => {
    const err = new AutomationRpcError(-32602, "boom");
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe("boom");
    expect(err.name).toBe("AutomationRpcError");
  });
});

describe("watcher.list", () => {
  test("returns empty list on a fresh db", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({ method: "watcher.list", params: {}, db });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    expect((out.value as { watchers: unknown[] }).watchers).toEqual([]);
  });
});

const PREDICATE = { relation: "owned_by", target: { type: "person", externalId: "p1" } };

describe("watcher.create / pause / resume / delete", () => {
  test("create inserts a row with graph_predicate_json null when omitted", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "alpha",
        conditionType: "alert_fired",
        conditionJson: '{"filter":{}}',
        actionType: "notify",
        actionJson: "{}",
      },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    const id = (out.value as { id: string }).id;
    expect(typeof id).toBe("string");
    const row = db.query("SELECT graph_predicate_json FROM watcher WHERE id = ?").get(id) as {
      graph_predicate_json: string | null;
    };
    expect(row.graph_predicate_json).toBeNull();
  });

  test("create accepts graph_predicate_json when provided", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "alpha",
        conditionType: "alert_fired",
        conditionJson: '{"filter":{}}',
        actionType: "notify",
        actionJson: "{}",
        graphPredicateJson: JSON.stringify(PREDICATE),
      },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    const id = (out.value as { id: string }).id;
    const row = db.query("SELECT graph_predicate_json FROM watcher WHERE id = ?").get(id) as {
      graph_predicate_json: string | null;
    };
    expect(row.graph_predicate_json).toBe(JSON.stringify(PREDICATE));
  });

  test("create rejects missing name", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.create",
        params: {
          conditionType: "alert_fired",
          conditionJson: '{"filter":{}}',
          actionType: "notify",
          actionJson: "{}",
        },
        db,
      }),
    ).rejects.toThrow(AutomationRpcError);
  });

  test("create accepts filter.affectedService on a condition kind that supports it", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "billing incidents",
        conditionType: "incident_opened",
        conditionJson: JSON.stringify({ filter: { affectedService: "billing" } }),
        actionType: "notify",
        actionJson: "{}",
      },
      db,
    });
    expect(out.kind).toBe("hit");
  });

  test("create rejects filter.affectedService on a kind with no timeline entity", async () => {
    // `alert_fired` has no graph entity carrying an affected service, so such a watcher would be
    // inert forever. Rejecting at creation is the same rule the unknown-conditionType check
    // already enforces: never store a watcher the engine cannot evaluate.
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.create",
        params: {
          name: "impossible",
          conditionType: "alert_fired",
          conditionJson: JSON.stringify({ filter: { affectedService: "billing" } }),
          actionType: "notify",
          actionJson: "{}",
        },
        db,
      }),
    ).rejects.toThrow(/affectedService/);
  });

  test.each([
    ["not JSON", { conditionJson: "{ not json" }, /not valid JSON/],
    ["no filter", { conditionJson: "{}" }, /"filter" object/],
    ["a list", { conditionJson: '[{"filter":{}}]' }, /"filter" object/],
    ["a service that is no text", { conditionJson: '{"filter":{"service":7}}' }, /filter\.service/],
    [
      "an affected service that is no text",
      { conditionJson: '{"filter":{"affectedService":7}}' },
      /filter\.affectedService/,
    ],
    ["a broken graph predicate", { graphPredicateJson: '{"any":true}' }, /relation|target/],
    ["an action the engine never performs", { actionType: "webhook" }, /only notify/],
  ])("create refuses %s and stores nothing", async (_label, bad, message) => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.create",
        params: {
          name: "broken",
          conditionType: "alert_fired",
          conditionJson: '{"filter":{}}',
          actionType: "notify",
          actionJson: "{}",
          ...bad,
        },
        db,
      }),
    ).rejects.toThrow(message);
    expect(db.query("SELECT COUNT(*) AS n FROM watcher").get()).toEqual({ n: 0 });
  });

  test("pause / resume toggle enabled", async () => {
    const db = seededDb();
    const create = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "alpha",
        conditionType: "alert_fired",
        conditionJson: '{"filter":{}}',
        actionType: "notify",
        actionJson: "{}",
      },
      db,
    });
    expect(create.kind).toBe("hit");
    if (create.kind !== "hit") return;
    const id = (create.value as { id: string }).id;
    const pause = await dispatchAutomationRpc({ method: "watcher.pause", params: { id }, db });
    expect(pause.kind).toBe("hit");
    expect((pause as { value: { ok: boolean } }).value.ok).toBe(true);
    let row = db.query("SELECT enabled FROM watcher WHERE id = ?").get(id) as { enabled: number };
    expect(row.enabled).toBe(0);
    const resume = await dispatchAutomationRpc({ method: "watcher.resume", params: { id }, db });
    expect(resume.kind).toBe("hit");
    expect((resume as { value: { ok: boolean } }).value.ok).toBe(true);
    row = db.query("SELECT enabled FROM watcher WHERE id = ?").get(id) as { enabled: number };
    expect(row.enabled).toBe(1);
  });

  test("delete removes the row", async () => {
    const db = seededDb();
    const create = await dispatchAutomationRpc({
      method: "watcher.create",
      params: {
        name: "alpha",
        conditionType: "alert_fired",
        conditionJson: '{"filter":{}}',
        actionType: "notify",
        actionJson: "{}",
      },
      db,
    });
    expect(create.kind).toBe("hit");
    if (create.kind !== "hit") return;
    const id = (create.value as { id: string }).id;
    const del = await dispatchAutomationRpc({ method: "watcher.delete", params: { id }, db });
    expect(del.kind).toBe("hit");
    expect((del as { value: { ok: boolean } }).value.ok).toBe(true);
    const row = db.query("SELECT id FROM watcher WHERE id = ?").get(id);
    expect(row).toBeNull();
  });

  test("delete rejects missing id", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({ method: "watcher.delete", params: {}, db }),
    ).rejects.toThrow(AutomationRpcError);
  });

  test("create rejects a condition type the engine cannot evaluate", async () => {
    const db = seededDb();
    await expect(
      dispatchAutomationRpc({
        method: "watcher.create",
        params: {
          name: "bogus",
          conditionType: "schedule",
          conditionJson: '{"filter":{}}',
          actionType: "notify",
          actionJson: "{}",
        },
        db,
      }),
    ).rejects.toThrow(AutomationRpcError);

    expect((db.query("SELECT COUNT(*) AS n FROM watcher").get() as { n: number }).n).toBe(0);
  });

  test("create accepts every supported condition type", async () => {
    const db = seededDb();
    for (const conditionType of ["alert_fired", "incident_opened", "deploy_failed"]) {
      const out = await dispatchAutomationRpc({
        method: "watcher.create",
        params: {
          name: `w-${conditionType}`,
          conditionType,
          conditionJson: '{"filter":{}}',
          actionType: "notify",
          actionJson: "{}",
        },
        db,
      });
      expect(out.kind).toBe("hit");
    }
    expect((db.query("SELECT COUNT(*) AS n FROM watcher").get() as { n: number }).n).toBe(3);
  });
});
