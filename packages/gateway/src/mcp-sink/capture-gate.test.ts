import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { resolveCaptureCapability } from "./capture-capability.ts";
import {
  type CaptureGateDeps,
  captureStatus,
  getCapture,
  listCaptures,
  revokeCapture,
  submitCapture,
} from "./capture-gate.ts";
import { CaptureAttemptLimiter } from "./capture-rate-limit.ts";
import type { CaptureStore } from "./capture-store.ts";
import {
  codeOf,
  codeOfAsync,
  MCP,
  NOTE,
  OPEN,
  OWNER,
  onConfig,
  setupCaptureGateTests,
} from "./testing/capture-gate.test-helpers.ts";

const fixture = setupCaptureGateTests();
const { auditRows } = fixture;

describe("submitCapture — success", () => {
  test("writes row + item + one audit row in one go, schedules embedding, returns live", async () => {
    expect(await submitCapture(fixture.deps, MCP, NOTE)).toEqual({ id: "cap_1", state: "live" });
    const row = fixture.deps.store.get("cap_1");
    expect(row).toMatchObject({
      kind: "note",
      state: "live",
      itemId: "nimbus:cap_1",
      clientLabel: "claude-code",
      sessionId: "c-mcp",
    });
    const item = fixture.db
      .query("SELECT service, type, title, body FROM item WHERE id = 'nimbus:cap_1'")
      .get();
    expect(item).toEqual({
      service: "nimbus",
      type: "capture",
      title: "Why WAL",
      body: "We chose WAL because…",
    });
    const meta = JSON.parse(
      (
        fixture.db.query("SELECT metadata FROM item WHERE id = 'nimbus:cap_1'").get() as {
          metadata: string;
        }
      ).metadata,
    ) as Record<string, unknown>;
    expect(meta).toMatchObject({
      captureKind: "note",
      captureId: "cap_1",
      agentAuthored: true,
      clientLabel: "claude-code",
    });
    expect(fixture.embedded).toEqual(["nimbus:cap_1"]);
    const a = auditRows();
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({
      action_type: "capture.submit",
      hitl_status: "not_required",
      session_id: "c-mcp",
    });
    expect(JSON.parse(a[0]?.action_json ?? "{}")).toMatchObject({
      captureId: "cap_1",
      kind: "note",
      outcome: "captured",
    });
  });

  test("a 600-character body lands in full (long-body cap, end to end)", async () => {
    const body = "x".repeat(600);
    await submitCapture(fixture.deps, MCP, { kind: "note", payload: { title: "Long", body } });
    const row = fixture.db.query("SELECT body FROM item WHERE id = 'nimbus:cap_1'").get() as {
      body: string;
    };
    expect(row.body).toHaveLength(600);
    expect(row.body).toBe(body);
  });

  test("audit failure rolls the whole write back (fail-closed)", async () => {
    fixture.db.run("DROP TABLE audit_log");
    await expect(submitCapture(fixture.deps, MCP, NOTE)).rejects.toThrow(/audit_log/);
    expect(fixture.deps.store.get("cap_1")).toBeUndefined();
    expect(fixture.db.query("SELECT 1 FROM item WHERE id = 'nimbus:cap_1'").get()).toBeNull();
    expect(fixture.embedded).toEqual([]);
  });
});

describe("submitCapture — ordered refusals", () => {
  test("1 disabled: refuses BEFORE reading the payload; counted, not audited", async () => {
    fixture.cap = resolveCaptureCapability({ ok: true, config: DEFAULT_MCP_SINK_CONFIG }, OPEN);
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, { kind: "note", payload: "not even an object" }),
      ),
    ).toBe("ERR_CAPTURE_DISABLED");
    expect(auditRows()).toEqual([]);
    expect(fixture.deps.refusals.snapshot()).toEqual({ ERR_CAPTURE_DISABLED: 1 });
  });

  test("2 a non-mcp client cannot submit; counted, not audited", async () => {
    expect(await codeOfAsync(() => submitCapture(fixture.deps, OWNER, NOTE))).toBe(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
    );
    expect(
      await codeOfAsync(() => submitCapture(fixture.deps, { clientId: "h", kind: "http" }, NOTE)),
    ).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    expect(auditRows()).toEqual([]);
  });

  test("3 attempt limit (4 × max_per_hour) fires before validation; counted, not audited", async () => {
    fixture.cap = onConfig({ maxPerHour: 1 });
    for (let i = 0; i < 4; i++)
      await codeOfAsync(() => submitCapture(fixture.deps, MCP, { kind: "note", payload: {} }));
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, NOTE))).toBe(
      "ERR_CAPTURE_RATE_LIMITED",
    );
    expect(auditRows()).toHaveLength(4);
    expect(
      auditRows().every((r) => JSON.parse(r.action_json).outcome === "ERR_CAPTURE_INVALID"),
    ).toBe(true);
    expect(fixture.deps.refusals.snapshot()["ERR_CAPTURE_RATE_LIMITED"]).toBe(1);
  });

  test("4 a kind outside config ∩ submittable is refused and audited", async () => {
    fixture.cap = onConfig({ kinds: ["note"] });
    expect(
      await codeOfAsync(() => submitCapture(fixture.deps, MCP, { kind: "decision", payload: {} })),
    ).toBe("ERR_CAPTURE_KIND_NOT_ALLOWED");
    fixture.cap = onConfig({ kinds: ["term"] });
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, NOTE))).toBe(
      "ERR_CAPTURE_KIND_NOT_ALLOWED",
    );
    const a = auditRows();
    expect(a).toHaveLength(2);
    expect(a.every((r) => r.hitl_status === "rejected")).toBe(true);
  });

  test("5 invalid payload is refused and audited without the payload", async () => {
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "" } }),
      ),
    ).toBe("ERR_CAPTURE_INVALID");
    const j = JSON.parse(auditRows()[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(j).toEqual({
      kind: "note",
      clientLabel: null,
      connection: MCP.clientId,
      outcome: "ERR_CAPTURE_INVALID",
    });
  });

  test("6 relatesTo must name existing items; a capture item only while live", async () => {
    upsertIndexedItem(fixture.db, {
      service: "github",
      type: "pr",
      externalId: "1",
      title: "PR",
      modifiedAt: 1,
      syncedAt: 1,
    });
    expect(
      (
        await submitCapture(fixture.deps, MCP, {
          kind: "note",
          payload: { body: "b", relatesTo: ["github:1"] },
        })
      ).state,
    ).toBe("live");
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "note",
          payload: { body: "b", relatesTo: ["github:404"] },
        }),
      ),
    ).toBe("ERR_CAPTURE_UNKNOWN_ITEM");
    // Review Focus 5: a revoked note's former item id is gone.
    revokeCapture(fixture.deps, OWNER, "cap_1");
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "note",
          payload: { body: "b", relatesTo: ["nimbus:cap_1"] },
        }),
      ),
    ).toBe("ERR_CAPTURE_UNKNOWN_ITEM");
  });

  test("7 durable hourly cap reads the TABLE, so a fresh limiter (restart) does not reset it", async () => {
    fixture.cap = onConfig({ maxPerHour: 1 });
    await submitCapture(fixture.deps, MCP, NOTE);
    fixture.deps = { ...fixture.deps, limiter: new CaptureAttemptLimiter() };
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, NOTE))).toBe(
      "ERR_CAPTURE_RATE_LIMITED",
    );
    fixture.clock += 3_600_001;
    expect((await submitCapture(fixture.deps, MCP, NOTE)).state).toBe("live");
  });

  test("the client label is sanitised before storage", async () => {
    await submitCapture(fixture.deps, MCP, { ...NOTE, clientLabel: "evil\u001b[2J" });
    expect(fixture.deps.store.get("cap_1")?.clientLabel).toBe("evil[2J");
  });

  test("a non-object input is refused as invalid", async () => {
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, "x"))).toBe(
      "ERR_CAPTURE_INVALID",
    );
  });
});

describe("revokeCapture", () => {
  test("owner revokes a live note: item gone, tombstone kept, one audit row", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    fixture.clock += 5;
    expect(revokeCapture(fixture.deps, OWNER, "cap_1")).toEqual({ id: "cap_1", state: "revoked" });
    expect(fixture.db.query("SELECT 1 FROM item WHERE id = 'nimbus:cap_1'").get()).toBeNull();
    expect(fixture.deps.store.get("cap_1")).toMatchObject({
      state: "revoked",
      payloadJson: null,
      decidedAt: fixture.clock,
    });
    const revokes = auditRows().filter((r) => r.action_type === "capture.revoke");
    expect(revokes).toHaveLength(1);
    expect(revokes[0]?.hitl_status).toBe("not_required");
  });

  test("Review Focus 2: revoking twice is a no-op success with no second audit row", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    revokeCapture(fixture.deps, OWNER, "cap_1");
    expect(revokeCapture(fixture.deps, OWNER, "cap_1")).toEqual({ id: "cap_1", state: "revoked" });
    expect(auditRows().filter((r) => r.action_type === "capture.revoke")).toHaveLength(1);
  });

  test("works while the sink is DISABLED (withdrawing agent text is always possible)", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    fixture.cap = resolveCaptureCapability({ ok: true, config: DEFAULT_MCP_SINK_CONFIG }, OPEN);
    expect(revokeCapture(fixture.deps, OWNER, "cap_1").state).toBe("revoked");
  });

  test("an mcp client cannot revoke; unknown ids are NOT_FOUND; a bad id is INVALID", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(codeOf(() => revokeCapture(fixture.deps, MCP, "cap_1"))).toBe(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
    );
    expect(codeOf(() => revokeCapture(fixture.deps, OWNER, "cap_404"))).toBe(
      "ERR_CAPTURE_NOT_FOUND",
    );
    expect(codeOf(() => revokeCapture(fixture.deps, OWNER, 7))).toBe("ERR_CAPTURE_INVALID");
  });

  // Wrap the real store; only markRevoked loses the race, and the post-race get reports `after`.
  function lostRaceDeps(after: "revoked" | "live"): CaptureGateDeps {
    const real = fixture.deps.store;
    let raced = false;
    const store = Object.create(real) as CaptureStore;
    store.markRevoked = () => {
      raced = true;
      return false;
    };
    store.get = (id: string) => {
      const r = real.get(id);
      return raced && r !== undefined ? { ...r, state: after } : r;
    };
    return { ...fixture.deps, store };
  }

  test("lost race, winner already revoked: success, no capture.revoke audit row from the loser", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(revokeCapture(lostRaceDeps("revoked"), OWNER, "cap_1")).toEqual({
      id: "cap_1",
      state: "revoked",
    });
    expect(auditRows().filter((r) => r.action_type === "capture.revoke")).toHaveLength(0);
  });

  test("lost race, row still live afterwards: ERR_CAPTURE_STATE", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(codeOf(() => revokeCapture(lostRaceDeps("live"), OWNER, "cap_1"))).toBe(
      "ERR_CAPTURE_STATE",
    );
  });

  test("a live note whose item was already deleted (data.delete) still revokes", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    fixture.db.run("DELETE FROM item WHERE id = 'nimbus:cap_1'");
    expect(revokeCapture(fixture.deps, OWNER, "cap_1").state).toBe("revoked");
  });
});

describe("list / get / status", () => {
  test("list returns every state, newest first, limit 1..200", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    fixture.clock += 1;
    await submitCapture(fixture.deps, MCP, { ...NOTE, payload: { title: "Second", body: "b" } });
    const out = listCaptures(fixture.deps, OWNER, {});
    expect(out.captures.map((c) => [c.id, c.title])).toEqual([
      ["cap_2", "Second"],
      ["cap_1", "Why WAL"],
    ]);
    expect(listCaptures(fixture.deps, OWNER, { state: "revoked" }).captures).toEqual([]);
    expect(codeOf(() => listCaptures(fixture.deps, OWNER, { limit: 0 }))).toBe(
      "ERR_CAPTURE_INVALID",
    );
    expect(codeOf(() => listCaptures(fixture.deps, OWNER, { state: "bogus" }))).toBe(
      "ERR_CAPTURE_INVALID",
    );
    expect(codeOf(() => listCaptures(fixture.deps, MCP, {}))).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    expect(listCaptures(fixture.deps, OWNER, { order: "asc" }).captures.map((c) => c.id)).toEqual([
      "cap_1",
      "cap_2",
    ]);
    expect(listCaptures(fixture.deps, OWNER, { order: "desc" }).captures.map((c) => c.id)).toEqual([
      "cap_2",
      "cap_1",
    ]);
    for (const order of ["ASC", "random", 1, "created_at; DROP TABLE capture"]) {
      expect(codeOf(() => listCaptures(fixture.deps, OWNER, { order }))).toBe(
        "ERR_CAPTURE_INVALID",
      );
    }
  });

  test("get returns the parsed payload; revoked returns payload null", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(getCapture(fixture.deps, OWNER, "cap_1").payload).toEqual({
      title: "Why WAL",
      body: "We chose WAL because…",
      tags: [],
      relatesTo: [],
    });
    revokeCapture(fixture.deps, OWNER, "cap_1");
    expect(getCapture(fixture.deps, OWNER, "cap_1").payload).toBeNull();
  });

  test("status reports enabled, kinds, counts and refusal counters; disabled names the reason", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(await captureStatus(fixture.deps)).toEqual({
      enabled: true,
      kinds: ["note", "decision", "term", "link"],
      pending: 0,
      maxPending: 100,
      maxPerHour: 30,
      refusedSinceStart: {},
      actionEnabled: false,
      proposableActionTypes: [],
      actionPending: 0,
      actionExpiringWithinHour: 0,
      actionMaxPending: 10,
      approveIn: "anywhere",
      actionTtlHours: 24,
    });
    fixture.cap = resolveCaptureCapability(
      { ok: true, config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true } },
      undefined,
    );
    expect(await captureStatus(fixture.deps)).toMatchObject({
      enabled: false,
      disabledReason: "policy",
    });
  });
});
