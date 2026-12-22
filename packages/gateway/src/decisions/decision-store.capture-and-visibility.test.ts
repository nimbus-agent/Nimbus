import { describe, expect, test } from "bun:test";
import { mergeLayerDocs, parseLayerDoc } from "../config/layered-merge.ts";
import {
  BUILTIN_SOURCE_MAPPING,
  resolveSourceMapping,
  type SourceMapping,
} from "../sources/source-mapping.ts";
import {
  agentDecisionOwned,
  clearDecisions,
  countByStatus,
  deleteAgentDecision,
  deleteEvidenceCitingItem,
  insertAgentDecision,
  listDecisions,
  markExtracted,
  upsertCandidate,
  writePassState,
} from "./decision-store.ts";
import { setupDecisionStoreTests } from "./testing/decision-store.test-helpers.ts";

const fixture = setupDecisionStoreTests();
const { candidate } = fixture;

describe("agent decisions (capture sink)", () => {
  const base = {
    id: "capture:cap_1",
    captureId: "cap_1",
    sourceItemId: "nimbus:cap_1",
    statement: "Adopt WAL",
    rationale: "fewer writer stalls",
    alternatives: ["rollback journal"],
    decidedAt: 5_000,
    evidence: [
      {
        kind: "source" as const,
        entityId: null,
        itemId: "slack:m1",
        label: "thread",
        url: null,
        occurredAt: null,
      },
    ],
    nowMs: 6_000,
  };
  const list = () =>
    listDecisions(fixture.db, {
      sinceMs: 0,
      minConfidence: 0,
      limit: 10,
      mapping: BUILTIN_SOURCE_MAPPING,
    });

  test("insertAgentDecision writes an extracted 'agent' row, confidence 1, with its evidence", () => {
    insertAgentDecision(fixture.db, base);
    const [r] = list();
    expect(r?.extractionSource).toBe("agent");
    expect(r?.status).toBe("extracted");
    expect(r?.confidence).toBe(1);
    expect(r?.alternatives).toEqual(["rollback journal"]);
    expect(r?.evidence.map((e) => e.itemId)).toEqual(["slack:m1"]);
    const owner = fixture.db
      .query("SELECT capture_id FROM decision_record WHERE id = ?")
      .get(base.id);
    expect(owner).toEqual({ capture_id: "cap_1" });
  });

  test("deleteAgentDecision removes only a row this capture owns, with its evidence", () => {
    insertAgentDecision(fixture.db, base);
    expect(agentDecisionOwned(fixture.db, base.id, "cap_other")).toBe(false);
    expect(deleteAgentDecision(fixture.db, base.id, "cap_other")).toBe(false);
    expect(list()).toHaveLength(1);
    expect(agentDecisionOwned(fixture.db, base.id, "cap_1")).toBe(true);
    expect(deleteAgentDecision(fixture.db, base.id, "cap_1")).toBe(true);
    expect(list()).toHaveLength(0);
    const ev = fixture.db.query("SELECT COUNT(*) AS n FROM decision_evidence").get() as {
      n: number;
    };
    expect(ev.n).toBe(0);
  });

  test("deleteAgentDecision never deletes a mined row, even one sharing the id shape", () => {
    candidate("m1", 1);
    markExtracted(
      fixture.db,
      "m1",
      { statement: "s", rationale: null, alternatives: [], extractionSource: "llm" },
      2,
    );
    expect(deleteAgentDecision(fixture.db, "m1", "cap_1")).toBe(false);
    expect(list()).toHaveLength(1);
  });

  test("deleteEvidenceCitingItem removes every evidence row naming the item, and only those", () => {
    insertAgentDecision(fixture.db, base);
    insertAgentDecision(fixture.db, {
      ...base,
      id: "capture:cap_2",
      captureId: "cap_2",
      evidence: [
        {
          kind: "source",
          entityId: null,
          itemId: "slack:m1",
          label: "a",
          url: null,
          occurredAt: null,
        },
        {
          kind: "source",
          entityId: null,
          itemId: "slack:m2",
          label: "b",
          url: null,
          occurredAt: null,
        },
      ],
    });
    expect(deleteEvidenceCitingItem(fixture.db, "slack:m1")).toBe(2);
    const left = fixture.db.query("SELECT item_id FROM decision_evidence").all();
    expect(left).toEqual([{ item_id: "slack:m2" }]);
  });

  test("clearDecisions (--rebuild) keeps 'agent' rows and their evidence, clears the rest", () => {
    insertAgentDecision(fixture.db, base);
    candidate("m1", 1);
    writePassState(fixture.db, {
      watermarkMs: 9,
      watermarkId: "x",
      lastPassAt: 9,
      lastPassNew: 1,
      scannedItems: 1,
    });
    clearDecisions(fixture.db);
    const ids = fixture.db.query("SELECT id FROM decision_record").all();
    expect(ids).toEqual([{ id: base.id }]);
    const ev = fixture.db.query("SELECT COUNT(*) AS n FROM decision_evidence").get() as {
      n: number;
    };
    expect(ev.n).toBe(1);
    const ps = fixture.db.query("SELECT COUNT(*) AS n FROM decision_pass_state").get() as {
      n: number;
    };
    expect(ps.n).toBe(0);
  });
});

describe("read visibility follows the effective source mapping", () => {
  function ownerMapping(body: string): SourceMapping {
    const doc = parseLayerDoc(
      { kind: "base", id: "base", path: "/virtual/base.toml" },
      `[sources]\n${body}\n`,
    );
    return resolveSourceMapping({ doc: mergeLayerDocs([doc]) });
  }
  const NO_SLACK = ownerMapping('exclude = ["slack:message"]');

  function item(id: string, service: string, type: string): void {
    fixture.db.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, pinned)
       VALUES (?, ?, ?, ?, ?, 1000, 1000, 0)`,
      [id, service, type, id, id],
    );
  }

  function extractedFrom(id: string, sourceItemId: string, decidedAt = 1_000): void {
    upsertCandidate(fixture.db, {
      id,
      sourceItemId,
      cueTier: "explicit",
      cueText: "we decided",
      priority: 0.5,
      decidedAt,
      nowMs: 5_000,
    });
    markExtracted(
      fixture.db,
      id,
      { statement: id, rationale: null, alternatives: [], extractionSource: "llm" },
      5_000,
    );
  }

  const rowCount = (): number =>
    (fixture.db.query("SELECT COUNT(*) AS n FROM decision_record").get() as { n: number }).n;
  const ids = (mapping: SourceMapping, limit = 10): string[] =>
    listDecisions(fixture.db, { sinceMs: 0, minConfidence: 0, limit, mapping }).map((r) => r.id);

  test("excluded type's rows are hidden from list and counts", () => {
    item("slack:m1", "slack", "message");
    item("jira:J-1", "jira", "issue");
    extractedFrom("slack-d", "slack:m1", 2_000);
    extractedFrom("jira-d", "jira:J-1", 1_000);
    upsertCandidate(fixture.db, {
      id: "slack-pending",
      sourceItemId: "slack:m1",
      cueTier: "explicit",
      cueText: "we decided",
      priority: 0.5,
      decidedAt: 1_000,
      nowMs: 5_000,
    });
    expect(rowCount()).toBe(3);

    expect(ids(NO_SLACK)).toEqual(["jira-d"]);
    expect(countByStatus(fixture.db, NO_SLACK)).toEqual({
      total: 1,
      pending: 0,
      extracted: 1,
      vetoed: 0,
    });
    expect(rowCount()).toBe(3);

    expect(ids(BUILTIN_SOURCE_MAPPING)).toEqual(["slack-d", "jira-d"]);
    expect(countByStatus(fixture.db, BUILTIN_SOURCE_MAPPING)).toEqual({
      total: 3,
      pending: 1,
      extracted: 2,
      vetoed: 0,
    });
    expect(rowCount()).toBe(3);
  });

  test("orphan decisions are shown", () => {
    extractedFrom("orphan", "slack:deleted");
    expect(ids(BUILTIN_SOURCE_MAPPING)).toEqual(["orphan"]);
    expect(ids(NO_SLACK)).toEqual(["orphan"]);
    expect(countByStatus(fixture.db, NO_SLACK).extracted).toBe(1);
  });

  test("agent decisions are never hidden", () => {
    item("nimbus:capture:c1", "nimbus", "capture");
    insertAgentDecision(fixture.db, {
      id: "capture:c1",
      captureId: "c1",
      sourceItemId: "nimbus:capture:c1",
      statement: "Adopt WAL",
      rationale: null,
      alternatives: [],
      decidedAt: 1_000,
      evidence: [],
      nowMs: 5_000,
    });
    const NO_ANYTHING = ownerMapping(
      `exclude = [${BUILTIN_SOURCE_MAPPING.typesFor("decisions")
        .map((t) => `"${t}"`)
        .join(", ")}]`,
    );
    expect(NO_ANYTHING.typesFor("decisions")).toEqual([]);
    for (const m of [BUILTIN_SOURCE_MAPPING, NO_SLACK, NO_ANYTHING]) {
      expect(ids(m)).toEqual(["capture:c1"]);
      expect(countByStatus(fixture.db, m).extracted).toBe(1);
    }
  });

  test("limit counts visible rows", () => {
    item("slack:m1", "slack", "message");
    item("jira:J-1", "jira", "issue");
    // The three hidden rows are the NEWEST, so a post-LIMIT filter would return nothing.
    extractedFrom("h1", "slack:m1", 9_000);
    extractedFrom("h2", "slack:m1", 8_000);
    extractedFrom("h3", "slack:m1", 7_000);
    extractedFrom("v1", "jira:J-1", 2_000);
    extractedFrom("v2", "jira:J-1", 1_000);
    expect(ids(NO_SLACK, 2)).toEqual(["v1", "v2"]);
  });
});
