import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  delegateStmt,
  type FakeDb,
  type FakeStmt,
  setupVerifyTests,
} from "./testing/verify.test-helpers.ts";
import { verifyIndex } from "./verify.ts";

setupVerifyTests();

// ---------------------------------------------------------------------------
// Line 133: row?.v ?? 0 right arm — MAX(version) over empty _schema_migrations
// returns a row with v: null, so applied defaults to 0.
// ---------------------------------------------------------------------------
describe("verifyIndex — schema_version null MAX(version) arm", () => {
  test("empty _schema_migrations → MAX(version) null → applied=0; expected=0 → ok", () => {
    const fresh = new Database(":memory:");
    // Create _schema_migrations without any rows so MAX(version) returns null
    fresh.run(
      "CREATE TABLE _schema_migrations (version INTEGER NOT NULL, applied_at TEXT NOT NULL)",
    );
    // PRAGMA user_version defaults to 0; expected=0 → both match → ok
    const result = verifyIndex(fresh, 0);
    const sv = result.findings.find((f) => f.label === "schema_version");
    expect(sv?.status).toBe("ok");
    fresh.close();
  });

  test("empty _schema_migrations → applied=0; expected=5 → fail with applied=0", () => {
    const fresh = new Database(":memory:");
    fresh.run(
      "CREATE TABLE _schema_migrations (version INTEGER NOT NULL, applied_at TEXT NOT NULL)",
    );
    const result = verifyIndex(fresh, 5);
    const sv = result.findings.find((f) => f.label === "schema_version");
    expect(sv?.status).toBe("fail");
    expect(sv?.detail).toContain("applied=0");
    fresh.close();
  });
});

// ---------------------------------------------------------------------------
// Line 144: uvRow?.user_version ?? 0 right arm — fake db returns null for
// PRAGMA user_version so uv defaults to 0.
// ---------------------------------------------------------------------------
describe("verifyIndex — schema_version uvRow null arm", () => {
  test("uvRow null for PRAGMA user_version → uv defaults to 0", () => {
    const real = new Database(":memory:");
    // Create _schema_migrations with a version=5 row so applied=5 but uv→null→0
    real.run(
      "CREATE TABLE _schema_migrations (version INTEGER NOT NULL, applied_at TEXT NOT NULL)",
    );
    real.run("INSERT INTO _schema_migrations (version, applied_at) VALUES (5, '2024-01-01')");

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        if (sql.includes("user_version")) {
          return {
            all() {
              return [];
            },
            get() {
              return null; // triggers ?? 0 at line 147
            },
          };
        }
        return delegateStmt(real, sql);
      },
      run(sql: string): void {
        real.run(sql);
      },
    };

    const result = verifyIndex(fake as unknown as Database, 5);
    const sv = result.findings.find((f) => f.label === "schema_version");
    // applied=5 === expected=5 but uv=0 !== expected=5 → FAIL
    expect(sv?.status).toBe("fail");
    expect(sv?.detail).toContain("user_version=0");
    real.close();
  });
});

// ---------------------------------------------------------------------------
// Line 147 FALSE right operand: applied === expectedVersion but uv !== expectedVersion
// Real & reachable: _schema_migrations has version=N but PRAGMA user_version = 0.
// ---------------------------------------------------------------------------
describe("verifyIndex — schema_version applied-ok but uv-mismatch", () => {
  test("applied=N matches expected but user_version=0 → FAIL detail has user_version=0", () => {
    const fresh = new Database(":memory:");
    fresh.run(
      "CREATE TABLE _schema_migrations (version INTEGER NOT NULL, applied_at TEXT NOT NULL)",
    );
    // Insert version=5 as applied (applied_at IS NOT NULL)
    fresh.run("INSERT INTO _schema_migrations (version, applied_at) VALUES (5, '2024-01-01')");
    // PRAGMA user_version stays at 0 (default) — we do NOT set it to 5

    const result = verifyIndex(fresh, 5);
    const sv = result.findings.find((f) => f.label === "schema_version");
    expect(sv?.status).toBe("fail");
    // applied=5 but uv=0 ≠ 5
    expect(sv?.detail).toContain("user_version=0");
    expect(sv?.detail).toContain("applied=5");
    fresh.close();
  });
});

// ---------------------------------------------------------------------------
// Line 159: checkSchemaVersion outer catch — uvRow?.user_version ?? 0 right arm.
// Triggered when _schema_migrations is absent (the catch fires) AND a fake db
// returns null for PRAGMA user_version so the ?? 0 arm executes.
// ---------------------------------------------------------------------------
describe("verifyIndex — schema_version outer catch uvRow null arm", () => {
  test("_schema_migrations missing AND uvRow null → uv defaults to 0 → expected=0 → ok", () => {
    // No _schema_migrations table → query throws → catch fires.
    // Inside catch, PRAGMA user_version returns null → ?? 0 → uv=0; expected=0 → ok.
    const real = new Database(":memory:");
    // real has no _schema_migrations — query will throw

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        if (sql.includes("user_version")) {
          return {
            all() {
              return [];
            },
            get() {
              return null; // triggers ?? 0 at line 159
            },
          };
        }
        return delegateStmt(real, sql);
      },
      run(sql: string): void {
        real.run(sql);
      },
    };

    const result = verifyIndex(fake as unknown as Database, 0);
    const sv = result.findings.find((f) => f.label === "schema_version");
    // uv=0 and expected=0 → ok
    expect(sv?.status).toBe("ok");
    real.close();
  });

  test("_schema_migrations missing AND uvRow null → uv defaults to 0 → expected=3 → fail", () => {
    const real = new Database(":memory:");

    const fake: FakeDb = {
      query(sql: string): FakeStmt {
        if (sql.includes("user_version")) {
          return {
            all() {
              return [];
            },
            get() {
              return null;
            },
          };
        }
        return delegateStmt(real, sql);
      },
      run(sql: string): void {
        real.run(sql);
      },
    };

    const result = verifyIndex(fake as unknown as Database, 3);
    const sv = result.findings.find((f) => f.label === "schema_version");
    expect(sv?.status).toBe("fail");
    expect(sv?.detail).toContain("_schema_migrations table missing");
    real.close();
  });
});
