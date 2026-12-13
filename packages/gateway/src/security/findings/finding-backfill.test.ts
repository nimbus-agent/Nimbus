import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { backfillSecurityFindings } from "./finding-backfill.ts";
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
