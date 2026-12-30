import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { findingArn, findingId } from "../connectors/guardduty/testing/findings.ts";
import { dbExec, dbRun } from "../db/write.ts";
import { resolverFor, serviceConfig, T0 } from "./__fixtures__/index-writers.ts";
import { writePagerdutyIncident } from "./__fixtures__/trigger-writers.ts";
import { getById, getByTriggerItem, listRecords, versionsOf } from "./incident-store.ts";
import {
  anyOwnerRecord,
  getOwnerRecord,
  getOwnerRecordOf,
  listOwnerRecords,
  ownerVersionsOf,
  resolveOwnerRef,
} from "./owner-records.ts";
import { putThreat, setState, threatItemId } from "./testing/threats.test-helpers.ts";
import { assembleThreat } from "./threat-record.ts";
import { relatedThreats } from "./threat-related.ts";

let db: Database;
beforeEach(() => {
  db = createMemoryIndexDb();
});
afterEach(() => db.close());

const record = (n: number): string => {
  const out = assembleThreat({ db, configs: new Map() }, threatItemId(n), T0);
  if (out.outcome === "missing") throw new Error("no such threat");
  return out.recordId;
};

describe("the owner's reads", () => {
  test("know the record of a threat, which the others do not", () => {
    expect(anyOwnerRecord(db)).toBe(false);
    const item = putThreat(db, 1, T0);
    const id = record(1);
    expect(anyOwnerRecord(db)).toBe(true);
    expect(getOwnerRecord(db, id)?.trigger_item_id).toBe(item);
    expect(getOwnerRecordOf(db, item)?.id).toBe(id);
    expect(ownerVersionsOf(db, id).map((v) => v.version)).toEqual([1]);
    expect(listOwnerRecords(db, { limit: 5, source: "guardduty" }).map((r) => r.id)).toEqual([id]);
    expect(listOwnerRecords(db, { limit: 5, source: "jira" })).toEqual([]);
    expect([getById(db, id), getByTriggerItem(db, item)]).toEqual([null, null]);
    expect([versionsOf(db, id), listRecords(db, { limit: 5 })]).toEqual([[], []]);
  });

  test("an outage is found as before", () => {
    const item = writePagerdutyIncident(
      db,
      { id: "A", openedAtMs: T0, priority: "P1" },
      resolverFor(serviceConfig({})),
    );
    expect(resolveOwnerRef(db, "A")).toMatchObject({ kind: "item", triggerItemId: item });
  });
});

describe("what a person typed", () => {
  test("a threat by its record, its item and its finding id, with and without a record", () => {
    const itemId = putThreat(db, 1, T0);
    for (const ref of [itemId, findingId(1)]) {
      expect(resolveOwnerRef(db, ref)).toEqual({ kind: "threat", itemId, recordId: null });
    }
    const recordId = record(1);
    for (const ref of [recordId, itemId, findingId(1)]) {
      expect(resolveOwnerRef(db, ref)).toEqual({ kind: "threat", itemId, recordId });
    }
    dbExec(db, "DELETE FROM item");
    for (const ref of [recordId, itemId]) {
      expect(resolveOwnerRef(db, ref)).toEqual({ kind: "threat", itemId, recordId });
    }
  });

  test("anything else as before; an id that names an outage too is ambiguous", () => {
    const itemId = putThreat(db, 1, T0);
    expect(resolveOwnerRef(db, "nothing")).toEqual({ kind: "none" });
    const insert =
      "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES (?, ?, ?, ?, 't', 1, 1)";
    dbRun(db, insert, ["github:1", "github", "issue", "1"]);
    dbRun(db, insert, ["guardduty:other", "guardduty", "note", "other"]);
    expect(resolveOwnerRef(db, "github:1").kind).toBe("not_a_trigger");
    expect(resolveOwnerRef(db, "guardduty:other").kind).toBe("not_a_trigger");
    dbRun(db, insert, [`jira:${findingId(1)}`, "jira", "alert", findingId(1)]);
    expect(resolveOwnerRef(db, findingId(1))).toEqual({
      kind: "ambiguous",
      candidates: [itemId, `jira:${findingId(1)}`],
    });
    expect(resolveOwnerRef(db, itemId).kind).toBe("threat");
    dbRun(db, insert, [`pagerduty:${findingId(1)}`, "pagerduty", "incident", findingId(1)]);
    const all = resolveOwnerRef(db, findingId(1));
    if (all.kind !== "ambiguous") throw new Error(all.kind);
    expect(all.candidates.toSorted()).toEqual([
      itemId,
      `jira:${findingId(1)}`,
      `pagerduty:${findingId(1)}`,
    ]);
  });
});

describe("what belongs to a threat", () => {
  const partOf = (n: number, sequence: number, severity = 8) =>
    putThreat(db, n, T0, {
      severity,
      top: { AssociatedAttackSequenceArn: findingArn(findingId(sequence)) },
    });

  test("nothing belongs to one that stands alone, or is not there any more", () => {
    putThreat(db, 1, T0);
    putThreat(db, 2, T0);
    expect(relatedThreats(db, threatItemId(1))).toBeNull();
    expect(relatedThreats(db, threatItemId(9))).toBeNull();
  });

  test("the parts of an attack sequence, open and worst first, with their records", () => {
    putThreat(db, 1, T0, { severity: 9 });
    partOf(2, 1, 5);
    partOf(3, 1, 8);
    partOf(4, 1, 9);
    partOf(5, 7);
    setState(db, 4, "archived", T0);
    const recordId = record(3);
    const out = relatedThreats(db, threatItemId(1));
    expect(out?.threats.map((t) => [t.itemId, t.severity, t.state, t.recordId])).toEqual([
      [threatItemId(3), "high", "open", recordId],
      [threatItemId(2), "medium", "open", null],
      [threatItemId(4), "critical", "archived", null],
    ]);
    expect([out?.relation, out?.more]).toEqual(["parts", 0]);
    expect(out?.markdown).toContain("## Findings of this attack sequence");
    expect(out?.markdown).toContain(`nimbus incident show ${recordId}`);
    expect(out?.markdown).toContain(`nimbus incident show ${threatItemId(2)}`);
  });

  test("the sequence a finding belongs to", () => {
    putThreat(db, 1, T0, { severity: 9 });
    partOf(2, 1);
    const out = relatedThreats(db, threatItemId(2));
    expect(out).toMatchObject({ relation: "sequence", more: 0 });
    expect(out?.threats.map((t) => t.itemId)).toEqual([threatItemId(1)]);
    expect(out?.markdown).toContain("## The attack sequence this finding belongs to");
  });

  test("at most 20, with the number of the rest; a damaged row is passed over", () => {
    putThreat(db, 100, T0, { severity: 9 });
    for (let n = 1; n <= 23; n++) partOf(n, 100);
    dbRun(db, "UPDATE item SET metadata = '{' WHERE id = ?", [threatItemId(23)]);
    const out = relatedThreats(db, threatItemId(100));
    expect([out?.threats.length, out?.more]).toEqual([20, 2]);
    expect(out?.markdown).toContain("2 more");
    expect(relatedThreats(db, threatItemId(23))).toBeNull();
  });
});
