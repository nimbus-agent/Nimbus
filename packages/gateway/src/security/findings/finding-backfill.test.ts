import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { BACKFILL_MARKER_KEY, backfillSecurityFindings } from "./finding-backfill.ts";
import { countSecurityFindings } from "./finding-store.ts";

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

// Raw SQL on purpose: it bypasses the upsert hook, as a pre-upgrade index would.
function rawItem(
  db: Database,
  service: string,
  type: string,
  ext: string,
  metadata: string | null,
) {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
     VALUES (?, ?, ?, ?, 't', 1, ?, 1)`,
    [`${service}:${ext}`, service, type, ext, metadata],
  );
}

const snyk = (db: Database, ext: string) =>
  rawItem(
    db,
    "snyk",
    "vulnerability",
    ext,
    JSON.stringify({
      severity: "High",
      advisory_ids: ["CVE-2024-1"],
      affected_package: "x",
      ecosystem: "npm",
    }),
  );

test("backfill projects pre-existing items once", () => {
  const db = freshDb();
  for (const e of ["a", "b", "c"]) snyk(db, e);
  expect(backfillSecurityFindings(db, { nowMs: 5 })).toEqual({ projected: 3 });
  expect(countSecurityFindings(db)).toBe(3);
  expect(backfillSecurityFindings(db)).toEqual({ projected: 0 });
  db.close();
});

test("backfill handles more items than one batch", () => {
  const db = freshDb();
  for (const e of ["a", "b", "c", "d", "e"]) snyk(db, e);
  expect(backfillSecurityFindings(db, { batchSize: 2 })).toEqual({ projected: 5 });
  db.close();
});

test("backfill terminates when projections are null", () => {
  const db = freshDb();
  for (let i = 0; i < 5; i++) {
    rawItem(
      db,
      "sonarqube",
      "code_issue",
      `n${i}`,
      JSON.stringify({ type: i % 2 ? "BUG" : "CODE_SMELL" }),
    );
  }
  rawItem(
    db,
    "sonarqube",
    "code_issue",
    "v",
    JSON.stringify({ type: "VULNERABILITY", severity: "MAJOR" }),
  );
  expect(backfillSecurityFindings(db, { batchSize: 2 })).toEqual({ projected: 1 });
  db.close();
});

test("backfill treats malformed or null metadata as empty", () => {
  const db = freshDb();
  rawItem(db, "snyk", "vulnerability", "bad", "{not json");
  rawItem(db, "snyk", "vulnerability", "nul", null);
  rawItem(db, "snyk", "vulnerability", "arr", "[1]");
  expect(backfillSecurityFindings(db)).toEqual({ projected: 3 });
  db.close();
});

test("backfill tolerates a pre-upgrade snyk row without advisory_ids or ecosystem", () => {
  const db = freshDb();
  rawItem(
    db,
    "snyk",
    "vulnerability",
    "old",
    JSON.stringify({ severity: "low", cve_id: "cve-2020-5", affected_package: "lodash" }),
  );
  expect(backfillSecurityFindings(db)).toEqual({ projected: 1 });
  const adv = db
    .query("SELECT advisory_id FROM security_finding_advisory WHERE item_id = 'snyk:old'")
    .all();
  expect(adv).toEqual([{ advisory_id: "CVE-2020-5" }]);
  const f = db.query("SELECT package FROM security_finding WHERE item_id = 'snyk:old'").get() as {
    package: string;
  };
  expect(f.package).toBe("unknown:lodash");
  db.close();
});

const meta = (db: Database, id: string) =>
  db
    .query("SELECT first_seen, last_seen, resolved_at FROM security_finding WHERE item_id = ?")
    .get(id) as {
    first_seen: number;
    last_seen: number;
    resolved_at: number | null;
  } | null;

test("backfill runs once: a marker skips later runs until it is deleted", () => {
  const db = freshDb();
  snyk(db, "a");
  expect(backfillSecurityFindings(db)).toEqual({ projected: 1 });
  snyk(db, "late"); // bypasses the hook
  expect(backfillSecurityFindings(db)).toEqual({ projected: 0 });
  expect(countSecurityFindings(db)).toBe(1);
  db.run("DELETE FROM _meta WHERE key = ?", [BACKFILL_MARKER_KEY]);
  expect(backfillSecurityFindings(db)).toEqual({ projected: 1 });
  db.close();
});

test("backfill uses the item's own synced_at, and keeps an existing finding's first_seen", () => {
  const db = freshDb();
  rawItem(
    db,
    "snyk",
    "vulnerability",
    "t",
    JSON.stringify({
      severity: "high",
      advisory_ids: ["CVE-1-1"],
      affected_package: "p",
      ecosystem: "npm",
    }),
  );
  db.run("UPDATE item SET synced_at = 777 WHERE id = 'snyk:t'");
  backfillSecurityFindings(db);
  expect(meta(db, "snyk:t")?.first_seen).toBe(777);
  db.run("DELETE FROM _meta WHERE key = ?", [BACKFILL_MARKER_KEY]);
  db.run("UPDATE item SET synced_at = 999 WHERE id = 'snyk:t'");
  backfillSecurityFindings(db); // already has a finding row: not revisited
  expect(meta(db, "snyk:t")?.first_seen).toBe(777);
  db.close();
});

test("backfill skips a throwing row, projects the rest and still sets the marker", () => {
  const db = freshDb();
  for (const e of ["a", "bad", "c"]) snyk(db, e);
  db.run(
    `CREATE TRIGGER poison BEFORE INSERT ON security_finding WHEN NEW.item_id = 'snyk:bad'
     BEGIN SELECT RAISE(ABORT, 'poison'); END`,
  );
  const orig = process.stderr.write.bind(process.stderr);
  const lines: string[] = [];
  process.stderr.write = ((c: string) => {
    lines.push(String(c));
    return true;
  }) as typeof process.stderr.write;
  let res: { projected: number };
  try {
    res = backfillSecurityFindings(db);
  } finally {
    process.stderr.write = orig;
  }
  expect(res).toEqual({ projected: 2 });
  expect(lines.join("")).toContain("snyk:bad");
  const has = (id: string) =>
    db.query("SELECT 1 FROM security_finding WHERE item_id = ?").get(id) !== null;
  expect(has("snyk:bad")).toBe(false);
  expect(has("snyk:a")).toBe(true);
  expect(has("snyk:c")).toBe(true);
  expect(db.query("SELECT 1 FROM _meta WHERE key = ?").get(BACKFILL_MARKER_KEY)).not.toBeNull();
  db.close();
});

test("backfill handles exactly batchSize rows followed by an empty page", () => {
  const db = freshDb();
  for (const e of ["a", "b"]) snyk(db, e);
  expect(backfillSecurityFindings(db, { batchSize: 2 })).toEqual({ projected: 2 });
  db.close();
});

test("backfill projects semgrep and wiz rows", () => {
  const db = freshDb();
  rawItem(
    db,
    "semgrep",
    "finding",
    "s1",
    JSON.stringify({ severity: "high", status: "open", rule_name: "r" }),
  );
  rawItem(
    db,
    "wiz",
    "issue",
    "w1",
    JSON.stringify({ severity: "HIGH", status: "OPEN", source_rule_id: "r", entity_id: "e" }),
  );
  expect(backfillSecurityFindings(db)).toEqual({ projected: 2 });
  db.close();
});
