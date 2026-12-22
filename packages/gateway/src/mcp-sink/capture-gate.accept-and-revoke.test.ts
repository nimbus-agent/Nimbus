import { describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import {
  computeTermStats,
  getTerm,
  markVetoed,
  upsertCandidate,
  upsertManualTerm,
} from "../glossary/glossary-store.ts";
import { deleteGraphEntitiesForItemKeys } from "../graph/relationship-graph.ts";
import { deleteItemByPrimaryKey } from "../index/item-store.ts";
import { sourceTypesFor } from "../sources/source-kinds.ts";
import { resolveCaptureCapability } from "./capture-capability.ts";
import {
  acceptCapture,
  getCapture,
  rejectCapture,
  revokeCapture,
  submitCapture,
} from "./capture-gate.ts";
import { CaptureStore } from "./capture-store.ts";
import {
  codeOf,
  MCP,
  OPEN,
  OWNER,
  setupCaptureGateTests,
} from "./testing/capture-gate.test-helpers.ts";

/** Written as a code point, never a literal or an escape sequence: the format hook can rewrite escapes into invisibles. */
const ZWSP = String.fromCodePoint(0x200b);

const fixture = setupCaptureGateTests();
const { auditRows, graphedItems } = fixture;

describe("accept", () => {
  test("decision: native row + capture item + embedding + one not_required audit row, in one transaction", async () => {
    const [ev] = graphedItems(1);
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "Adopt WAL", evidence: [ev] },
    });
    const r = acceptCapture(fixture.deps, OWNER, id);
    expect(r).toEqual({ id, state: "accepted", nativeRef: `capture:${id}` });
    const row = fixture.deps.store.get(id);
    expect(row?.itemId).toBe(`nimbus:${id}`);
    expect(fixture.embedded).toEqual([`nimbus:${id}`]);
    const d = fixture.db
      .query("SELECT extraction_source, capture_id FROM decision_record WHERE id = ?")
      .get(`capture:${id}`);
    expect(d).toEqual({ extraction_source: "agent", capture_id: id });
    const accepts = auditRows().filter((a) => a.action_type === "capture.accept");
    expect(accepts).toHaveLength(1);
    expect(accepts[0]?.hitl_status).toBe("not_required");
    expect(JSON.parse(accepts[0]?.action_json ?? "{}")).toMatchObject({
      captureId: id,
      outcome: "accepted",
    });
  });

  test("Review Focus 4: a second accept refuses ERR_CAPTURE_STATE and writes nothing more", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: "WAL", definition: "log" },
    });
    acceptCapture(fixture.deps, OWNER, id);
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_STATE");
    expect(auditRows().filter((a) => a.action_type === "capture.accept")).toHaveLength(1);
  });

  test("a lost race inside the transaction rolls the native write back", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    class LosingStore extends CaptureStore {
      override markAccepted(): boolean {
        return false;
      }
    }
    const losing = { ...fixture.deps, store: new LosingStore(fixture.db) };
    expect(codeOf(() => acceptCapture(losing, OWNER, id))).toBe("ERR_CAPTURE_STATE");
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get()).toEqual({ n: 0 });
    expect(
      fixture.db.query("SELECT COUNT(*) AS n FROM item WHERE service = 'nimbus'").get(),
    ).toEqual({
      n: 0,
    });
    expect(fixture.deps.store.get(id)?.state).toBe("proposed");
  });

  test("Review Focus 5: an evidence item deleted since submit refuses; the capture stays proposed", async () => {
    const [ev] = graphedItems(1);
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s", evidence: [ev] },
    });
    deleteItemByPrimaryKey(fixture.db, String(ev));
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_UNKNOWN_ITEM");
    expect(fixture.deps.store.get(id)?.state).toBe("proposed");
  });

  function seedManualWal(): void {
    upsertManualTerm(fixture.db, {
      termKey: "wal",
      displayTerm: "WAL",
      definition: "the owner's own",
      synonyms: [],
      nearMisses: [],
      stats: computeTermStats(fixture.db, "wal", sourceTypesFor("glossary")),
      score: 0,
      nowMs: 1,
    });
  }

  test("term over a manual row refuses ERR_CAPTURE_SUPERSEDED and stays proposed", async () => {
    seedManualWal();
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: "WAL", definition: "log" },
    });
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_SUPERSEDED");
    expect(fixture.deps.store.get(id)?.state).toBe("proposed");
    expect(auditRows().filter((a) => a.action_type === "capture.accept")).toHaveLength(0);
    expect(getTerm(fixture.db, "wal")?.definition).toBe("the owner's own");
  });

  test("a zero-width character cannot disguise a key the owner already authored", async () => {
    seedManualWal();
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: `W${ZWSP}AL`, definition: "log" },
    });
    const stored = fixture.deps.store.get(id);
    expect(stored?.payloadJson).not.toContain(ZWSP);
    expect(JSON.parse(stored?.payloadJson ?? "{}")).toMatchObject({ term: "WAL", termKey: "wal" });
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_SUPERSEDED");
    expect(getTerm(fixture.db, "wal")?.definition).toBe("the owner's own");
  });

  test("term over a MODEL-vetoed row accepts: the owner's accept outranks the classifier", async () => {
    upsertCandidate(fixture.db, {
      key: "wal",
      surface: "WAL",
      form: "phrase",
      stats: computeTermStats(fixture.db, "wal", sourceTypesFor("glossary")),
      score: 1,
      nowMs: 1,
    });
    markVetoed(fixture.db, "wal", 2);
    expect(getTerm(fixture.db, "wal")?.status).toBe("vetoed"); // positive control
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "term",
      payload: { term: "WAL", definition: "log" },
    });
    expect(acceptCapture(fixture.deps, OWNER, id)).toMatchObject({ state: "accepted" });
    expect(getTerm(fixture.db, "wal")).toMatchObject({
      status: "consolidated",
      definitionSource: "agent",
      definition: "log",
    });
    expect(revokeCapture(fixture.deps, OWNER, id).state).toBe("revoked");
    expect(getTerm(fixture.db, "wal")).toBeNull();
  });

  test("link whose endpoint left the graph refuses ERR_CAPTURE_LINK_UNRESOLVED and stays proposed", async () => {
    const [a, b] = graphedItems(2);
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "link",
      payload: { fromItemId: a, toItemId: b, relation: "fixes" },
    });
    deleteGraphEntitiesForItemKeys(fixture.db, [String(a)]);
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe(
      "ERR_CAPTURE_LINK_UNRESOLVED",
    );
    expect(fixture.deps.store.get(id)?.state).toBe("proposed");
  });

  test("a link accepts into a captured_* edge", async () => {
    const [a, b] = graphedItems(2);
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "link",
      payload: { fromItemId: a, toItemId: b, relation: "fixes" },
    });
    expect(acceptCapture(fixture.deps, OWNER, id)).toMatchObject({ state: "accepted" });
    const n = fixture.db
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'captured_fixes'")
      .get() as { n: number };
    expect(n.n).toBe(1);
  });

  test("an mcp client cannot accept; a disabled sink freezes accept but not reject", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    expect(codeOf(() => acceptCapture(fixture.deps, MCP, id))).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
    fixture.cap = resolveCaptureCapability(
      { ok: true, config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: false } },
      OPEN,
    );
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_DISABLED");
    expect(rejectCapture(fixture.deps, OWNER, id).state).toBe("rejected");
  });

  test("unknown id, bad id and a live note all refuse", async () => {
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, "cap_404"))).toBe(
      "ERR_CAPTURE_NOT_FOUND",
    );
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, 7))).toBe("ERR_CAPTURE_INVALID");
    const { id } = await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "b" } });
    expect(codeOf(() => acceptCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_STATE");
  });

  test("a proposed row with no payload (CHECK forbids it on disk) refuses ERR_CAPTURE_STATE", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    class NoPayloadStore extends CaptureStore {
      override get(rowId: string) {
        const r = super.get(rowId);
        return r === undefined ? r : { ...r, payloadJson: null };
      }
    }
    const broken = { ...fixture.deps, store: new NoPayloadStore(fixture.db) };
    expect(codeOf(() => acceptCapture(broken, OWNER, id))).toBe("ERR_CAPTURE_STATE");
  });

  test("an audit append failure rolls the whole accept back", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    fixture.db.run("DROP TABLE audit_log");
    expect(() => acceptCapture(fixture.deps, OWNER, id)).toThrow(/audit_log/);
    expect(fixture.deps.store.get(id)?.state).toBe("proposed");
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get()).toEqual({ n: 0 });
    expect(
      fixture.db.query("SELECT COUNT(*) AS n FROM item WHERE service = 'nimbus'").get(),
    ).toEqual({
      n: 0,
    });
    expect(fixture.embedded).toEqual([]);
  });
});

describe("revoke — accepted captures", () => {
  test("an accepted decision: native row, evidence, item and payload go; native_ref stays", async () => {
    const [ev] = graphedItems(1);
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s", evidence: [ev] },
    });
    acceptCapture(fixture.deps, OWNER, id);
    const evidenceRows = (): unknown =>
      fixture.db
        .query("SELECT COUNT(*) AS n FROM decision_evidence WHERE decision_id = ?")
        .get(`capture:${id}`);
    expect(evidenceRows()).toEqual({ n: 1 }); // positive control: the accept wrote it
    expect(revokeCapture(fixture.deps, OWNER, id)).toEqual({ id, state: "revoked" });
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get()).toEqual({ n: 0 });
    expect(evidenceRows()).toEqual({ n: 0 });
    expect(
      fixture.db.query("SELECT COUNT(*) AS n FROM item WHERE id = ?").get(`nimbus:${id}`),
    ).toEqual({
      n: 0,
    });
    const row = fixture.deps.store.get(id);
    expect(row?.payloadJson).toBeNull();
    expect(row?.nativeRef).toBe(`capture:${id}`);
    expect(JSON.parse(auditRows().at(-1)?.action_json ?? "{}")).toMatchObject({
      outcome: "revoked",
      nativeRef: `capture:${id}`,
    });
  });

  test("a newer accepted term takes the row over; revoking the older leaves it, and get() says superseded", async () => {
    const a = (
      await submitCapture(fixture.deps, MCP, {
        kind: "term",
        payload: { term: "WAL", definition: "old" },
      })
    ).id;
    acceptCapture(fixture.deps, OWNER, a);
    const b = (
      await submitCapture(fixture.deps, MCP, {
        kind: "term",
        payload: { term: "WAL", definition: "new" },
      })
    ).id;
    acceptCapture(fixture.deps, OWNER, b);
    expect(getCapture(fixture.deps, OWNER, a).nativeStatus).toBe("superseded");
    expect(getCapture(fixture.deps, OWNER, b).nativeStatus).toBe("owned");
    revokeCapture(fixture.deps, OWNER, a);
    expect(
      fixture.db.query("SELECT definition FROM glossary_term WHERE term_key = 'wal'").get(),
    ).toEqual({
      definition: "new",
    });
  });

  test("a link triple named by two accepted captures survives revoking one", async () => {
    const [x, y] = graphedItems(2);
    const p = { kind: "link", payload: { fromItemId: x, toItemId: y, relation: "fixes" } };
    const a = (await submitCapture(fixture.deps, MCP, p)).id;
    const b = (await submitCapture(fixture.deps, MCP, p)).id;
    acceptCapture(fixture.deps, OWNER, a);
    acceptCapture(fixture.deps, OWNER, b);
    revokeCapture(fixture.deps, OWNER, a);
    expect(getCapture(fixture.deps, OWNER, b).nativeStatus).toBe("owned");
    revokeCapture(fixture.deps, OWNER, b);
    expect(
      fixture.db
        .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'captured_fixes'")
        .get(),
    ).toEqual({ n: 0 });
  });

  test("revoking a note removes evidence rows citing it; the decision stays", async () => {
    const note = (
      await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "context" } })
    ).id;
    const dec = (
      await submitCapture(fixture.deps, MCP, {
        kind: "decision",
        payload: { statement: "s", evidence: [`nimbus:${note}`] },
      })
    ).id;
    acceptCapture(fixture.deps, OWNER, dec);
    revokeCapture(fixture.deps, OWNER, note);
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_evidence").get()).toEqual({ n: 0 });
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get()).toEqual({ n: 1 });
  });

  test("a proposed or rejected capture cannot be revoked; a revoked one is a no-op success", async () => {
    const { id } = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    expect(codeOf(() => revokeCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_STATE");
    acceptCapture(fixture.deps, OWNER, id);
    revokeCapture(fixture.deps, OWNER, id);
    expect(revokeCapture(fixture.deps, OWNER, id)).toEqual({ id, state: "revoked" });
  });

  test("nativeStatus is null for notes and non-accepted rows", async () => {
    const n = (await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "b" } })).id;
    expect(getCapture(fixture.deps, OWNER, n).nativeStatus).toBeNull();
  });
});
