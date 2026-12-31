// `incident.proposals { store: false }` (owner ruling 2026-12-21): the record's proposals are derived and
// returned, and nothing is written. The editor reads proposals this way, since I63 says it writes nothing.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type Harness,
  makeRemediationHarness,
  NOW,
} from "../../test/helpers/remediation-harness.ts";
import { LocalIndex } from "../index/local-index.ts";

let db: Database;
let localIndex: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
});
afterEach(() => db.close());

const harness = (): Harness => makeRemediationHarness(db, localIndex, {});

/** Everything about the proposal table a write would change. */
const tableState = () =>
  db
    .query(
      "SELECT COUNT(*) AS n, MAX(updated_at_ms) AS last, GROUP_CONCAT(status) AS s FROM incident_proposal",
    )
    .get();

describe("remediation.preview", () => {
  test("on a record nothing was stored for, derives every proposal and writes nothing", () => {
    const h = harness();
    const before = tableState();
    const out = h.svc.preview(h.recordId);
    expect(tableState()).toEqual(before);
    expect(out.proposals).toEqual([]);
    expect(out.derived.map((d) => d.kind)).toEqual(["rollback_deploy", "acknowledge", "close"]);
    const rb = out.derived[0];
    expect(rb?.id).toMatch(/^prp_[0-9a-f]{16}$/);
    expect(rb).toMatchObject({
      toolId: "argocd_app_rollback",
      input: { name: "pay-app", id: 6 },
      confidence: null,
    });
    expect(Object.keys(rb ?? {}).sort()).toEqual([
      "confidence",
      "evidence",
      "id",
      "input",
      "kind",
      "toolId",
    ]);
    expect(out).toMatchObject({ recordId: h.recordId, version: 1, advisory: false });
  });

  test("a stored proposal is listed as stored, and only the others are derived, with the ids storing would use", () => {
    const h = harness();
    const stored = h.svc.proposals(h.recordId).proposals;
    db.run("DELETE FROM incident_proposal WHERE kind <> 'rollback_deploy'");
    const before = tableState();
    const out = h.svc.preview(h.recordId);
    expect(tableState()).toEqual(before);
    expect(out.proposals.map((p) => p.kind)).toEqual(["rollback_deploy"]);
    expect(out.derived.map((d) => d.kind)).toEqual(["acknowledge", "close"]);
    expect(out.derived.map((d) => d.id)).toEqual(
      stored.filter((p) => p.kind !== "rollback_deploy").map((p) => p.id),
    );
  });

  test("a stored proposed row past its expiry reads expired, and the row is not changed", () => {
    const h = harness();
    h.svc.proposals(h.recordId);
    db.run("UPDATE incident_proposal SET expires_at_ms = ? WHERE kind = 'acknowledge'", [NOW - 1]);
    const before = tableState();
    const out = h.svc.preview(h.recordId);
    expect(tableState()).toEqual(before);
    const byKind = Object.fromEntries(out.proposals.map((p) => [p.kind, p.status]));
    expect(byKind).toEqual({
      rollback_deploy: "proposed",
      acknowledge: "expired",
      close: "proposed",
    });
    expect(out.derived).toEqual([]);
  });
});
