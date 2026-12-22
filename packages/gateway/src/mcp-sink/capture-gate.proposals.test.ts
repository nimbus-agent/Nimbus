import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { captureStatus, listCaptures, rejectCapture, submitCapture } from "./capture-gate.ts";
import { CaptureStore, FINISHED_RETENTION_MS } from "./capture-store.ts";
import {
  codeOf,
  codeOfAsync,
  MCP,
  OWNER,
  onConfig,
  setupCaptureGateTests,
} from "./testing/capture-gate.test-helpers.ts";

const fixture = setupCaptureGateTests();
const { auditRows, graphedItems } = fixture;

describe("submit — proposals", () => {
  test("a decision is stored proposed: no item, no embedding, audited not_required/proposed", async () => {
    const r = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "Adopt WAL" },
    });
    expect(r.state).toBe("proposed");
    expect(fixture.deps.store.get(r.id)?.itemId).toBeNull();
    const items = fixture.db
      .query("SELECT COUNT(*) AS n FROM item WHERE service = 'nimbus' AND type = 'capture'")
      .get() as { n: number };
    expect(items.n).toBe(0);
    expect(fixture.embedded).toEqual([]);
    const n = (sql: string): number => (fixture.db.query(sql).get() as { n: number }).n;
    expect(n("SELECT COUNT(*) AS n FROM decision_record")).toBe(0);
    const last = auditRows().at(-1);
    expect(last?.hitl_status).toBe("not_required");
    expect(JSON.parse(last?.action_json ?? "{}")).toMatchObject({
      kind: "decision",
      outcome: "proposed",
    });
  });

  test("a term proposal writes no glossary row", async () => {
    await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: "WAL", definition: "log" },
    });
    const g = fixture.db.query("SELECT COUNT(*) AS n FROM glossary_term").get() as { n: number };
    expect(g.n).toBe(0);
  });

  test("step 8: the pending cap refuses a proposal (audited) but never a note", async () => {
    fixture.cap = onConfig({ maxPending: 1 });
    await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: "WAL", definition: "log" },
    });
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "term",
          payload: { term: "MVCC", definition: "x" },
        }),
      ),
    ).toBe("ERR_CAPTURE_QUEUE_FULL");
    expect(JSON.parse(auditRows().at(-1)?.action_json ?? "{}")).toMatchObject({
      outcome: "ERR_CAPTURE_QUEUE_FULL",
    });
    expect(
      (await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "still fine" } }))
        .state,
    ).toBe("live");
  });

  test("step 6: a link refuses an unknown item, then an ungraphed one, then a capture item", async () => {
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "link",
          payload: { fromItemId: "x:1", toItemId: "y:2", relation: "fixes" },
        }),
      ),
    ).toBe("ERR_CAPTURE_UNKNOWN_ITEM");
    expect(JSON.parse(auditRows().at(-1)?.action_json ?? "{}")).toMatchObject({
      kind: "link",
      outcome: "ERR_CAPTURE_UNKNOWN_ITEM",
    });
    upsertIndexedItem(fixture.db, {
      service: "filesystem",
      type: "file",
      externalId: "a",
      title: "a",
      modifiedAt: 1,
      syncedAt: 1,
    });
    upsertIndexedItem(fixture.db, {
      service: "filesystem",
      type: "file",
      externalId: "b",
      title: "b",
      modifiedAt: 1,
      syncedAt: 1,
    });
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "link",
          payload: { fromItemId: "filesystem:a", toItemId: "filesystem:b", relation: "fixes" },
        }),
      ),
    ).toBe("ERR_CAPTURE_LINK_UNRESOLVED");
    const refused = auditRows().at(-1);
    expect(refused?.hitl_status).toBe("rejected");
    expect(JSON.parse(refused?.action_json ?? "{}")).toMatchObject({
      kind: "link",
      outcome: "ERR_CAPTURE_LINK_UNRESOLVED",
    });
    const note = await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "n" } });
    const [pr] = graphedItems(1);
    expect(
      await codeOfAsync(() =>
        submitCapture(fixture.deps, MCP, {
          kind: "link",
          payload: { fromItemId: `nimbus:${note.id}`, toItemId: pr, relation: "relates_to" },
        }),
      ),
    ).toBe("ERR_CAPTURE_LINK_UNRESOLVED");
  });

  test("a link between two graphed items is accepted as a proposal", async () => {
    const [a, b] = graphedItems(2);
    expect(
      (
        await submitCapture(fixture.deps, MCP, {
          kind: "link",
          payload: { fromItemId: a, toItemId: b, relation: "fixes" },
        })
      ).state,
    ).toBe("proposed");
    const r = fixture.db
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type LIKE 'captured_%'")
      .get() as { n: number };
    expect(r.n).toBe(0);
  });

  test("a validation failure on a proposal kind is audited and rethrown", async () => {
    expect(
      await codeOfAsync(() => submitCapture(fixture.deps, MCP, { kind: "decision", payload: {} })),
    ).toBe("ERR_CAPTURE_INVALID");
    const last = auditRows().at(-1);
    expect(last?.hitl_status).toBe("rejected");
    expect(JSON.parse(last?.action_json ?? "{}")).toMatchObject({
      kind: "decision",
      outcome: "ERR_CAPTURE_INVALID",
    });
  });

  test("a link whose ids are 300 characters each lists with a 120-character title", () => {
    const [a, b] = graphedItems(2);
    fixture.deps.store.insert({
      id: "cap_long",
      kind: "link",
      state: "proposed",
      itemId: null,
      payloadJson: JSON.stringify({
        fromItemId: `${a ?? ""}${"x".repeat(300)}`,
        toItemId: `${b ?? ""}${"y".repeat(300)}`,
        relation: "fixes",
      }),
      payloadBytes: 700,
      clientLabel: null,
      labelSource: "declared",
      sessionId: "c-mcp",
      createdAt: fixture.clock,
      expiresAt: null,
    });
    const listed = listCaptures(fixture.deps, OWNER, { state: "proposed" });
    expect(listed.captures[0]?.title).toHaveLength(120);
  });

  test("captureStatus counts proposals as pending; kinds now lists all four", async () => {
    await submitCapture(fixture.deps, MCP, { kind: "decision", payload: { statement: "s" } });
    const s = await captureStatus(fixture.deps);
    expect(s.pending).toBe(1);
    expect([...s.kinds].sort()).toEqual(["decision", "link", "note", "term"]);
  });
});

describe("reject", () => {
  test("proposed to rejected with decided_at, one rejected audit row, nothing native", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    fixture.clock += 5;
    expect(rejectCapture(fixture.deps, OWNER, id)).toEqual({ id, state: "rejected" });
    expect(fixture.deps.store.get(id)?.decidedAt).toBe(fixture.clock);
    const rej = auditRows().filter((a) => a.action_type === "capture.reject");
    expect(rej.map((a) => a.hitl_status)).toEqual(["rejected"]);
    expect(JSON.parse(rej[0]?.action_json ?? "{}")).toMatchObject({ outcome: "rejected" });
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get()).toEqual({ n: 0 });
  });

  test("reject prunes rejected rows decided more than 90 days ago", async () => {
    const a = (
      await submitCapture(fixture.deps, MCP, { kind: "decision", payload: { statement: "a" } })
    ).id;
    rejectCapture(fixture.deps, OWNER, a);
    expect(fixture.deps.store.get(a)).toBeDefined();
    fixture.clock += FINISHED_RETENTION_MS + 1;
    const b = (
      await submitCapture(fixture.deps, MCP, { kind: "decision", payload: { statement: "b" } })
    ).id;
    rejectCapture(fixture.deps, OWNER, b);
    expect(fixture.deps.store.get(a)).toBeUndefined();
    expect(fixture.deps.store.get(b)?.state).toBe("rejected");
  });

  test("rejecting a non-proposed capture refuses ERR_CAPTURE_STATE; mcp refuses FORBIDDEN", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    expect(codeOf(() => rejectCapture(fixture.deps, MCP, id))).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    rejectCapture(fixture.deps, OWNER, id);
    expect(codeOf(() => rejectCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_STATE");
    expect(codeOf(() => rejectCapture(fixture.deps, OWNER, "cap_404"))).toBe(
      "ERR_CAPTURE_NOT_FOUND",
    );
    expect(codeOf(() => rejectCapture(fixture.deps, OWNER, 3))).toBe("ERR_CAPTURE_INVALID");
    expect(auditRows().filter((a) => a.action_type === "capture.reject")).toHaveLength(1);
  });

  test("a lost race refuses ERR_CAPTURE_STATE and writes no audit row", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    class LosingStore extends CaptureStore {
      override markRejected(): boolean {
        return false;
      }
    }
    const losing = { ...fixture.deps, store: new LosingStore(fixture.db) };
    expect(codeOf(() => rejectCapture(losing, OWNER, id))).toBe("ERR_CAPTURE_STATE");
    expect(auditRows().filter((a) => a.action_type === "capture.reject")).toHaveLength(0);
  });
});
