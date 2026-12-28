import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { appendBootMarker } from "./egress-boot-marker.ts";
import { THIS_BINARY_COVERAGE } from "./egress-coverage.ts";
import { appendEgressEntry } from "./egress-ledger.ts";
import type { EgressEntry } from "./egress-record.ts";
import {
  EGRESS_SOURCE_TYPES,
  isMarkerSourceType,
  MARKER_SOURCE_TYPES,
} from "./egress-source-type.ts";
import {
  countOutboundEgress,
  egressHead,
  listEgress,
  proveWindow,
  verifyEgressChain,
} from "./egress-verify.ts";

function e(over: Partial<EgressEntry> = {}): EgressEntry {
  return {
    timestamp: 100,
    sourceType: "task",
    sourceId: "s",
    destination: "email",
    method: "email.send",
    payloadSummary: "{}",
    hitlStatus: "approved",
    resultStatus: "authorized",
    ...over,
  };
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
});
afterEach(() => db.close());

describe("verifyEgressChain", () => {
  test("an empty ledger verifies ok with 0 rows", () => {
    expect(verifyEgressChain(db)).toEqual({ ok: true, verifiedRows: 0 });
  });
  test("verifies a chain longer than one page and detects a tampered row in a later page", () => {
    const total = 2_300;
    db.transaction(() => {
      for (let i = 1; i <= total; i += 1) appendEgressEntry(db, e({ timestamp: i }));
    })();
    expect(verifyEgressChain(db)).toEqual({ ok: true, verifiedRows: total });
    db.run("UPDATE egress_ledger SET timestamp = 999999 WHERE id = 2105");
    const bad = verifyEgressChain(db);
    expect(bad.ok).toBe(false);
    expect(bad.brokenAt).toBe(2105);
    expect(bad.verifiedRows).toBe(2104);
    expect(verifyEgressChain(db, 1_500).brokenAt).toBe(2105);
  });
  test("verifying from a mid-chain id walks only the later rows, linked to the row it starts after", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1 }));
    appendEgressEntry(db, e({ method: "b.y", timestamp: 2 }));
    appendEgressEntry(db, e({ method: "c.z", timestamp: 3 }));
    const firstId = (
      db.query(`SELECT id FROM egress_ledger ORDER BY id ASC LIMIT 1`).get() as { id: number }
    ).id;
    expect(verifyEgressChain(db, firstId)).toEqual({ ok: true, verifiedRows: 2 });
  });
  test("verifying from an id that is not in the ledger links the first later row to genesis and so fails", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1 }));
    appendEgressEntry(db, e({ method: "b.y", timestamp: 2 }));
    const r = verifyEgressChain(db, 9_999_999);
    expect(r).toEqual({ ok: true, verifiedRows: 0 });
    const firstId = (
      db.query(`SELECT id FROM egress_ledger ORDER BY id ASC LIMIT 1`).get() as { id: number }
    ).id;
    db.run(`DELETE FROM egress_ledger WHERE id = ?`, [firstId]);
    const broken = verifyEgressChain(db, firstId);
    expect(broken.ok).toBe(false);
  });
  test("a clean 3-row chain verifies ok", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1 }));
    appendEgressEntry(db, e({ method: "b.y", timestamp: 2 }));
    appendEgressEntry(db, e({ method: "c.z", timestamp: 3 }));
    const r = verifyEgressChain(db);
    expect(r.ok).toBe(true);
    expect(r.verifiedRows).toBe(3);
  });
  test("a tampered data field is detected via row_hash mismatch", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1 }));
    appendEgressEntry(db, e({ method: "b.y", timestamp: 2 }));
    const id = (
      db.query(`SELECT id FROM egress_ledger ORDER BY id ASC LIMIT 1`).get() as { id: number }
    ).id;
    db.run(`UPDATE egress_ledger SET destination = 'evil' WHERE id = ?`, [id]);
    const r = verifyEgressChain(db);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(id);
    expect(r.reason).toMatch(/row_hash mismatch/);
  });
  test("a post-write hitl_status flip is detected via row_hash mismatch", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1, hitlStatus: "rejected" }));
    const id = (
      db.query(`SELECT id FROM egress_ledger ORDER BY id ASC LIMIT 1`).get() as { id: number }
    ).id;
    // Flip the persisted consent decision without touching any other field.
    db.run(`UPDATE egress_ledger SET hitl_status = 'approved' WHERE id = ?`, [id]);
    const r = verifyEgressChain(db);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(id);
    expect(r.reason).toMatch(/row_hash mismatch/);
  });
  test("a tampered prev_hash is detected via linkage check", () => {
    appendEgressEntry(db, e({ method: "a.x", timestamp: 1 }));
    appendEgressEntry(db, e({ method: "b.y", timestamp: 2 }));
    appendEgressEntry(db, e({ method: "c.z", timestamp: 3 }));
    expect(verifyEgressChain(db).ok).toBe(true);
    // Fetch the second row's id — the one whose prev_hash we'll corrupt.
    const secondId = (
      db.query(`SELECT id FROM egress_ledger ORDER BY id ASC LIMIT 1 OFFSET 1`).get() as {
        id: number;
      }
    ).id;
    // Mutate ONLY prev_hash (no hashed data field changes) so only the linkage check fires.
    db.run(`UPDATE egress_ledger SET prev_hash = ? WHERE id = ?`, ["0".repeat(64), secondId]);
    const r = verifyEgressChain(db);
    expect(r.ok).toBe(false);
    expect(r.brokenAt).toBe(secondId);
    expect(r.reason).toMatch(/prev_hash mismatch/);
  });
});

describe("egressHead", () => {
  test("reports the head hash and count", () => {
    appendEgressEntry(db, e());
    const h = egressHead(db);
    expect(h.count).toBe(1);
    expect(h.head).toMatch(/^[0-9a-f]{64}$/);
  });
  test("an empty ledger reports the genesis head and count 0", () => {
    const h = egressHead(db);
    expect(h.count).toBe(0);
    expect(h.head).toBe("0".repeat(64));
  });
});

describe("listEgress", () => {
  test("filters by since/until and respects limit", () => {
    appendEgressEntry(db, e({ timestamp: 10 }));
    appendEgressEntry(db, e({ timestamp: 20 }));
    appendEgressEntry(db, e({ timestamp: 30 }));
    expect(listEgress(db, { since: 15, until: 25 })).toHaveLength(1);
    expect(listEgress(db, { limit: 2 })).toHaveLength(2);
  });

  test("lists, chains and verifies a standing_approved row (the fourth status, SA1)", () => {
    appendEgressEntry(db, e({ timestamp: 10, hitlStatus: "standing_approved" }));
    appendEgressEntry(db, e({ timestamp: 11 }));
    expect(listEgress(db, {}).map((r) => r.hitlStatus)).toEqual(["standing_approved", "approved"]);
    expect(verifyEgressChain(db, 0).ok).toBe(true);
  });
});

/** n chained rows, timestamps 1..n, ids 1..n. Appended, never INSERTed — a raw
 *  insert produces rows whose row_hash does not chain, which would fail
 *  verifyEgressChain for a reason that has nothing to do with what is asserted. */
function seedLedger(n: number): void {
  for (let i = 1; i <= n; i++) {
    appendEgressEntry(db, e({ timestamp: i, method: `m.${i}` }));
  }
}

describe("listEgress ordering and cursor", () => {
  test("defaults to id ASC — the order proveWindow's digest is built on", () => {
    seedLedger(5);
    expect(listEgress(db, {}).map((r) => r.id)).toEqual([1, 2, 3, 4, 5]);
  });

  test("order: desc returns the NEWEST rows first", () => {
    seedLedger(5);
    expect(listEgress(db, { order: "desc" }).map((r) => r.id)).toEqual([5, 4, 3, 2, 1]);
  });

  test("order: desc with a limit keeps the newest, not the oldest", () => {
    // The whole point. `id ASC` + LIMIT drops the most recent rows, which is the
    // worst direction for a surface whose job is to say what just left.
    seedLedger(5);
    expect(listEgress(db, { order: "desc", limit: 2 }).map((r) => r.id)).toEqual([5, 4]);
  });

  test("before is an exclusive cursor, paging backwards without gaps or repeats", () => {
    seedLedger(5);
    const page1 = listEgress(db, { order: "desc", limit: 2 });
    const page2 = listEgress(db, { order: "desc", limit: 2, before: page1[1]?.id });
    expect(page1.map((r) => r.id)).toEqual([5, 4]);
    expect(page2.map((r) => r.id)).toEqual([3, 2]);
  });

  test("before composes with the since/until window rather than replacing it", () => {
    seedLedger(5);
    const rows = listEgress(db, { order: "desc", before: 4, limit: 10, since: 2 });
    expect(rows.map((r) => r.id)).toEqual([3, 2]);
  });

  test("the existing limit clamp still applies to a descending read", () => {
    seedLedger(3);
    expect(listEgress(db, { order: "desc", limit: 999_999 })).toHaveLength(3);
  });

  test("proveWindow's rows are unchanged by this task", () => {
    // Pin the coupling explicitly: proveWindow shares listEgress, and
    // digestEgressWindow hashes the rows IN THE ORDER returned. If this ever
    // reads descending, every receipt already issued stops matching. A failure
    // here means "you changed a signed artifact", not "update the expectation".
    seedLedger(4);
    expect(proveWindow(db, {}).rows.map((r) => r.id)).toEqual([1, 2, 3, 4]);
  });
});

describe("proveWindow", () => {
  test("a zero-egress window reports outboundEgressEvents 0 and verifies ok", () => {
    const out = proveWindow(db, { since: 0, until: 1000 });
    expect(out.completeness.outboundEgressEvents).toBe(0);
    expect(out.verify.ok).toBe(true);
    expect(out.rows).toHaveLength(0);
  });
  test("a window with no covering boot marker is indeterminate, never a clean zero", () => {
    const out = proveWindow(db, {});
    expect(out.completeness.outboundEgressEvents).toBe(0);
    // 0 events, intact chain — and STILL not provable, because nothing recorded what was observed.
    expect(out.completeness.indeterminate).toBe(true);
    expect(out.completeness.coverage.task).toBe("none");
  });
  test("with a boot marker, a clean window is determinate and reports its coverage", () => {
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1_000);
    const out = proveWindow(db, {});
    expect(out.completeness.indeterminate).toBe(false);
    expect(out.completeness.coverage.task).toBe("per-call");
    expect(out.completeness.coverage.model).toBe("per-call");
    expect(out.completeness.outboundEgressEvents).toBe(0); // the marker itself is not counted
    // Whole-shape pin: a field added to (or dropped from) `completeness` shows up here as a visible
    // diff instead of silently passing the single-field probes above.
    expect(out.completeness).toEqual({
      coverage: THIS_BINARY_COVERAGE,
      outboundEgressEvents: 0,
      indeterminate: false,
    });
  });
  test("a window with one dispatch reports exactly that row", () => {
    appendEgressEntry(db, e({ timestamp: 50, method: "email.send" }));
    const out = proveWindow(db, { since: 0, until: 100 });
    expect(out.completeness.outboundEgressEvents).toBe(1);
    expect(out.rows[0]?.method).toBe("email.send");
  });
  test("marker rows are not counted as outbound egress events", () => {
    // One real gated action…
    appendEgressEntry(
      db,
      e({ timestamp: 50, sourceType: "task", destination: "jira", method: "jira.issue.create" }),
    );
    // …and one prune tombstone, which carries resultStatus 'authorized' but sends NOTHING.
    appendEgressEntry(
      db,
      e({
        timestamp: 51,
        sourceType: "prune",
        sourceId: "boundary-hash",
        destination: "local",
        method: "egress.prune",
      }),
    );
    const out = proveWindow(db, {});
    expect(out.completeness.outboundEgressEvents).toBe(1);
  });

  // Fix 1 (soundness): a row appended in the SAME MILLISECOND as a covering boot marker is
  // indistinguishable from it by `timestamp` alone. These regressions insert the egress row FIRST
  // (lower `id` — the true append order) and the boot marker SECOND at an identical timestamp, so
  // the marker cannot honestly vouch for having observed that row. Both must report `indeterminate`
  // — a sound implementation must fail closed on the tie rather than assume the marker came first.
  test("BOUNDED window: an egress row sharing the covering marker's timestamp is NOT covered", () => {
    appendEgressEntry(db, e({ timestamp: 500, destination: "email", method: "email.send" }));
    appendBootMarker(db, THIS_BINARY_COVERAGE, 500); // same millisecond, appended AFTER (higher id)
    const out = proveWindow(db, { since: 500, until: 1000 });
    expect(out.completeness.indeterminate).toBe(true);
    expect(out.completeness.coverage.task).toBe("none");
  });
  test("UNBOUNDED window: an egress row sharing the first marker's timestamp is NOT covered", () => {
    appendEgressEntry(db, e({ timestamp: 500, destination: "email", method: "email.send" }));
    appendBootMarker(db, THIS_BINARY_COVERAGE, 500); // same millisecond, appended AFTER (higher id)
    const out = proveWindow(db, {});
    expect(out.completeness.indeterminate).toBe(true);
    expect(out.completeness.coverage.task).toBe("none");
  });
});

/**
 * `nimbus prove` is the product's honesty primitive: the number it prints is a claim about how
 * much left this machine. Before this, `outboundEgressEvents` was derived by filtering the rows
 * `listEgress` returned — a page capped at 1000 and ordered `id ASC` — so any window with more
 * than a page of rows under-reported, dropped the NEWEST rows while doing it, and still said
 * `indeterminate: false` with `verify.ok: true`. A confident wrong number is worse than an
 * admitted unknown, which is the rule the rest of this module is built around.
 */
describe("proveWindow — the count is not a page", () => {
  const PAGE = 1000; // listEgress' default page size

  test("counts every outbound row in the window, well past the page limit", () => {
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1);
    const total = PAGE * 3;
    for (let i = 0; i < total; i++) {
      appendEgressEntry(db, e({ timestamp: 100 + i, method: `m.${String(i)}` }));
    }

    const out = proveWindow(db, {});

    expect(out.completeness.outboundEgressEvents).toBe(total);
    // The page itself stays bounded — that is deliberate, it crosses IPC.
    expect(out.rows).toHaveLength(PAGE);
    // ...but it must announce that it is a page, not the window.
    expect(out.rowsTruncated).toBe(true);
    expect(out.rowsTotal).toBe(total + 1); // + the boot marker row
    expect(out.completeness.indeterminate).toBe(false);
  });

  test("counts past the page limit inside an explicit since/until window too", () => {
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1);
    for (let i = 0; i < PAGE + 500; i++) {
      appendEgressEntry(db, e({ timestamp: 100 + i, method: `m.${String(i)}` }));
    }
    const out = proveWindow(db, { since: 100, until: 100 + PAGE + 500 });
    expect(out.completeness.outboundEgressEvents).toBe(PAGE + 500);
  });

  test("a window that fits in one page reports rowsTruncated false", () => {
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1);
    appendEgressEntry(db, e({ timestamp: 100 }));
    const out = proveWindow(db, {});
    expect(out.rowsTruncated).toBe(false);
    expect(out.completeness.outboundEgressEvents).toBe(1);
  });

  test("blocked rows are never counted as outbound, at any size", () => {
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1);
    for (let i = 0; i < PAGE + 10; i++) {
      appendEgressEntry(db, e({ timestamp: 100 + i, resultStatus: "blocked" }));
    }
    appendEgressEntry(db, e({ timestamp: 9000 }));
    expect(proveWindow(db, {}).completeness.outboundEgressEvents).toBe(1);
  });
});

/**
 * A bounded `--since` window (`nimbus prove --since 7d`) is covered by the last boot marker AT OR
 * BEFORE `since` plus every marker booted inside the window — a long ledger with many markers must
 * not read indeterminate just because the window is narrow.
 */
describe("proveWindow — a bounded window over a ledger with many boot markers", () => {
  const DAY = 86_400_000;
  const NOW = 100 * DAY;

  function seedMarkersAndRows(): void {
    for (let d = 1; d <= 90; d += 3) appendBootMarker(db, THIS_BINARY_COVERAGE, d * DAY);
    appendEgressEntry(db, e({ timestamp: 95 * DAY }));
    appendEgressEntry(db, e({ timestamp: 99 * DAY }));
  }

  test("a 7d window with an earlier marker before `since` is determinate and counts only its own rows", () => {
    seedMarkersAndRows();
    const out = proveWindow(db, { since: NOW - 7 * DAY, until: NOW });
    expect(out.completeness.indeterminate).toBe(false);
    expect(out.completeness.coverage).toEqual(THIS_BINARY_COVERAGE);
    expect(out.completeness.outboundEgressEvents).toBe(2);
    expect(out.rowsTotal).toBe(2);
    expect(out.rows.every((r) => r.timestamp >= NOW - 7 * DAY)).toBe(true);
  });

  test("a window starting before the first marker is indeterminate (its start is unobserved)", () => {
    seedMarkersAndRows();
    const out = proveWindow(db, { since: DAY / 2, until: NOW });
    expect(out.completeness.indeterminate).toBe(true);
  });

  test("and it says when the ledger's first boot marker was written, so a client can say what to ask instead", () => {
    // A new install asked for `--since 7d` got only "no readable boot marker ... covers it".
    seedMarkersAndRows();
    const out = proveWindow(db, { since: DAY / 2, until: NOW });
    expect(out.completeness.firstBootMarkerAt).toBe(DAY);
  });

  test("a covered window, the whole ledger, and a window before every marker carry no such time", () => {
    seedMarkersAndRows();
    expect(
      "firstBootMarkerAt" in proveWindow(db, { since: NOW - 7 * DAY, until: NOW }).completeness,
    ).toBe(false);
    expect("firstBootMarkerAt" in proveWindow(db, {}).completeness).toBe(false);
    // No marker inside it either: there is nothing later to point at.
    expect("firstBootMarkerAt" in proveWindow(db, { since: 1, until: DAY / 2 }).completeness).toBe(
      false,
    );
  });

  test("a marker written by a different binary version before `since` makes the window indeterminate", () => {
    // parseCoverage is deliberately strict (see egress-coverage.test.ts): a marker that does not
    // parse claims nothing, so a window whose covering marker is such a row cannot be proven.
    appendBootMarker(db, THIS_BINARY_COVERAGE, 1);
    appendEgressEntry(
      db,
      e({ timestamp: 5, sourceType: "boot", method: "egress.boot", sourceId: "task=per-call" }),
    );
    const out = proveWindow(db, { since: 10, until: 20 });
    expect(out.completeness.indeterminate).toBe(true);
    // Another reason entirely: a marker does precede the window, it is just unreadable.
    expect("firstBootMarkerAt" in out.completeness).toBe(false);
  });
});

/**
 * The SQL predicate in `countOutboundEgress` and the TypeScript predicate `isMarkerSourceType` are
 * two encodings of one rule. Asserting them against each other for EVERY member of the frozen
 * source-type union is what stops them drifting: adding a member to `MARKER_SOURCE_TYPES` without
 * teaching the SQL about it (or the reverse) fails here rather than silently mis-counting egress.
 */
describe("countOutboundEgress — marker parity with isMarkerSourceType", () => {
  test("every source type is counted iff it is not a marker", () => {
    let expected = 0;
    for (const [i, sourceType] of EGRESS_SOURCE_TYPES.entries()) {
      appendEgressEntry(db, e({ timestamp: 100 + i, sourceType, method: `m.${sourceType}` }));
      if (!isMarkerSourceType(sourceType)) expected++;
    }
    expect(countOutboundEgress(db, {})).toBe(expected);
    // Guard against the loop asserting nothing if the union is emptied.
    expect(expected).toBeGreaterThan(0);
    expect(EGRESS_SOURCE_TYPES.length - expected).toBe(MARKER_SOURCE_TYPES.size);
  });

  test("an UNRECOGNISED source type counts, rather than vanishing from the total", () => {
    // isMarkerSourceType documents this: "Unknown values are NOT markers — an unknown row counts."
    // A `NOT IN (...)` predicate would agree, but a naive `IN (known outbound types)` would not,
    // and would under-report — the direction that matters for a proof.
    appendEgressEntry(db, e({ timestamp: 100, sourceType: "not-a-known-type" as never }));
    expect(countOutboundEgress(db, {})).toBe(1);
  });
});

describe("verifyEgressChain: the inclusive upper bound (IC4 10.1)", () => {
  test("with no toId the result is exactly what it was", () => {
    for (let i = 1; i <= 5; i += 1) appendEgressEntry(db, e({ timestamp: i }));
    expect(verifyEgressChain(db)).toEqual({ ok: true, verifiedRows: 5 });
    expect(verifyEgressChain(db, 2)).toEqual({ ok: true, verifiedRows: 3 });
  });

  test("a break after toId is not reported; a break inside the range is", () => {
    for (let i = 1; i <= 6; i += 1) appendEgressEntry(db, e({ timestamp: i }));
    db.run("UPDATE egress_ledger SET method = 'tampered' WHERE id = 5");
    expect(verifyEgressChain(db, 1, 4)).toEqual({ ok: true, verifiedRows: 3 });
    const bad = verifyEgressChain(db, 1, 5);
    expect(bad.ok).toBe(false);
    expect(bad.brokenAt).toBe(5);
  });

  test("toId below fromId throws", () => {
    for (let i = 1; i <= 3; i += 1) appendEgressEntry(db, e({ timestamp: i }));
    expect(() => verifyEgressChain(db, 3, 2)).toThrow(RangeError);
  });
});
