import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  deleteAllItemsForService,
  deleteItemByServiceExternal,
  upsertIndexedItem,
} from "../../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { countSecurityFindings } from "./finding-store.ts";

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

function putSnykRaw(db: Database, externalId: string, at: number, extra: Record<string, unknown>) {
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    putSnyk(db, externalId, at, extra);
  } finally {
    process.stderr.write = orig;
  }
}

function putSnyk(db: Database, externalId: string, at: number, extra: Record<string, unknown>) {
  upsertIndexedItem(db, {
    service: "snyk",
    type: "vulnerability",
    externalId,
    title: "vuln",
    modifiedAt: at,
    syncedAt: at,
    metadata: {
      severity: "High",
      advisory_ids: ["cve-2024-2", "CVE-2024-1"],
      ecosystem: "pip",
      affected_package: "django",
      ...extra,
    },
  });
}

type FindingRow = {
  status: string;
  first_seen: number;
  last_seen: number;
  resolved_at: number | null;
  package: string | null;
};
const finding = (db: Database, id: string) =>
  db.query("SELECT * FROM security_finding WHERE item_id = ?").get(id) as FindingRow | null;
const advisories = (db: Database, id: string) =>
  (
    db
      .query("SELECT advisory_id FROM security_finding_advisory WHERE item_id = ? ORDER BY 1")
      .all(id) as { advisory_id: string }[]
  ).map((r) => r.advisory_id);

test("a snyk item upsert writes one finding and its advisories", () => {
  const db = freshDb();
  putSnyk(db, "v1", 1000, {});
  expect(countSecurityFindings(db)).toBe(1);
  expect(finding(db, "snyk:v1")?.package).toBe("pypi:django");
  expect(advisories(db, "snyk:v1")).toEqual(["CVE-2024-1", "CVE-2024-2"]);
  putSnyk(db, "v1", 1500, { advisory_ids: ["CVE-2024-9"] });
  expect(advisories(db, "snyk:v1")).toEqual(["CVE-2024-9"]);
  db.close();
});

function putSonar(db: Database, at: number, status: string) {
  upsertIndexedItem(db, {
    service: "sonarqube",
    type: "code_issue",
    externalId: "s1",
    title: "issue",
    modifiedAt: at,
    syncedAt: at,
    metadata: {
      type: "VULNERABILITY",
      severity: "MAJOR",
      status,
      rule: "java:S1",
      project_key: "k",
    },
  });
}

test("re-upsert keeps first_seen and moves status", () => {
  const db = freshDb();
  putSnyk(db, "v1", 1000, {});
  putSnyk(db, "v1", 2000, { ignored: true });
  const sup = finding(db, "snyk:v1");
  expect(sup?.status).toBe("suppressed");
  expect(sup?.first_seen).toBe(1000);
  expect(sup?.last_seen).toBe(2000);
  putSonar(db, 3000, "OPEN");
  expect(finding(db, "sonarqube:s1")?.resolved_at).toBeNull();
  putSonar(db, 4000, "RESOLVED");
  expect(finding(db, "sonarqube:s1")?.status).toBe("resolved");
  expect(finding(db, "sonarqube:s1")?.resolved_at).toBe(4000);
  putSonar(db, 5000, "RESOLVED");
  expect(finding(db, "sonarqube:s1")?.resolved_at).toBe(4000);
  expect(finding(db, "sonarqube:s1")?.first_seen).toBe(3000);
  putSonar(db, 6000, "OPEN");
  expect(finding(db, "sonarqube:s1")?.status).toBe("open");
  expect(finding(db, "sonarqube:s1")?.resolved_at).toBeNull();
  db.close();
});

test("a sonarqube issue that stops being a VULNERABILITY loses its finding", () => {
  const db = freshDb();
  const put = (type: string) =>
    upsertIndexedItem(db, {
      service: "sonarqube",
      type: "code_issue",
      externalId: "i1",
      title: "issue",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: { type, severity: "MAJOR", status: "OPEN", rule: "java:S1", project_key: "k1" },
    });
  put("VULNERABILITY");
  expect(countSecurityFindings(db)).toBe(1);
  put("CODE_SMELL");
  expect(countSecurityFindings(db)).toBe(0);
  db.close();
});

test("delete paths remove findings and advisories", () => {
  const db = freshDb();
  putSnyk(db, "v1", 1000, {});
  putSnyk(db, "v2", 1000, {});
  deleteItemByServiceExternal(db, "snyk", "v1");
  expect(finding(db, "snyk:v1")).toBeNull();
  expect(advisories(db, "snyk:v1")).toEqual([]);
  expect(countSecurityFindings(db)).toBe(1);
  deleteAllItemsForService(db, "snyk");
  expect(countSecurityFindings(db)).toBe(0);
  const adv = db.query("SELECT COUNT(*) AS n FROM security_finding_advisory").get() as {
    n: number;
  };
  expect(adv.n).toBe(0);
  db.close();
});

test("a non-security item upsert writes nothing", () => {
  const db = freshDb();
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "1",
    title: "pr",
    modifiedAt: 1,
    syncedAt: 1,
    metadata: { severity: "High" },
  });
  expect(countSecurityFindings(db)).toBe(0);
  db.close();
});

test("a non-projected upsert touches no security table", () => {
  const db = freshDb();
  db.run("DROP TABLE security_finding_advisory");
  db.run("DROP TABLE security_finding");
  const orig = process.stderr.write.bind(process.stderr);
  const calls: unknown[] = [];
  process.stderr.write = ((chunk: unknown) => {
    calls.push(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    upsertIndexedItem(db, {
      service: "github",
      type: "pr",
      externalId: "2",
      title: "pr",
      modifiedAt: 1,
      syncedAt: 1,
    });
  } finally {
    process.stderr.write = orig;
  }
  expect(calls).toHaveLength(0);
  expect(db.query("SELECT 1 FROM item WHERE id = 'github:2'").get()).not.toBeNull();
  db.close();
});

test("a failing findings write does not abort the item upsert", () => {
  const db = freshDb();
  db.run("DROP TABLE security_finding_advisory");
  db.run("DROP TABLE security_finding");
  const orig = process.stderr.write.bind(process.stderr);
  const calls: unknown[] = [];
  process.stderr.write = ((chunk: unknown) => {
    calls.push(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    putSnyk(db, "v9", 1000, {});
  } finally {
    process.stderr.write = orig;
  }
  expect(db.query("SELECT 1 FROM item WHERE id = 'snyk:v9'").get()).not.toBeNull();
  expect(calls).toHaveLength(1);
  db.close();
});

test("a failed findings write inside an outer transaction rolls back alone", () => {
  const db = freshDb();
  putSnyk(db, "v1", 1000, {});
  db.run(
    "CREATE TRIGGER boom BEFORE INSERT ON security_finding_advisory WHEN NEW.advisory_id = 'CVE-2024-9' BEGIN SELECT RAISE(ABORT, 'boom'); END",
  );
  db.transaction(() => {
    expect(() =>
      putSnykRaw(db, "v1", 2000, { advisory_ids: ["CVE-2024-9"], ignored: true }),
    ).not.toThrow();
  })();
  const f = finding(db, "snyk:v1");
  expect(f?.status).toBe("open");
  expect(f?.last_seen).toBe(1000);
  expect(advisories(db, "snyk:v1")).toEqual(["CVE-2024-1", "CVE-2024-2"]);
  db.close();
});
