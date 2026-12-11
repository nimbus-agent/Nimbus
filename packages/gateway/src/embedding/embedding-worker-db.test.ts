import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { LocalIndex } from "../index/local-index.ts";
import { setupDb } from "./embedding-worker-db.ts";

// The refusal arms of setupDb (a newer index, a hot journal) are covered beside the other
// openers in index/migrations/schema-refusal.test.ts. These are the sqlite-vec arms after the
// migrations, which a runner whose extension loads never takes on its own.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-embedding-worker-db-"));
});

afterEach(() => {
  rmDirWithRetry(dir);
});

describe("setupDb sqlite-vec steps", () => {
  test("vec unavailable: returns a migrated handle with foreign keys on, and asks for no tables", () => {
    let missingAsked = false;
    let seenVersion: number | undefined;
    const db = setupDb(join(dir, "nimbus.db"), {
      ensureVec: (_db, v) => {
        seenVersion = v;
        return false;
      },
      missingVec: () => {
        missingAsked = true;
        return ["vec_items"];
      },
    });
    try {
      expect(seenVersion).toBe(LocalIndex.SCHEMA_VERSION);
      expect(missingAsked).toBe(false);
      const fk = db.query("PRAGMA foreign_keys").get() as { foreign_keys: number };
      expect(fk.foreign_keys).toBe(1);
    } finally {
      db.close();
    }
  });

  test("vec loaded but a table unrecoverable: closes the handle and names the tables", () => {
    let handle: Database | undefined;
    let caught: unknown;
    try {
      setupDb(join(dir, "nimbus.db"), {
        ensureVec: () => true,
        missingVec: (db) => {
          handle = db;
          return ["vec_items_384", "vec_items_768"];
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(
      "sqlite-vec table(s) missing and could not be recreated: vec_items_384, vec_items_768",
    );
    expect(handle).toBeDefined();
    // A closed bun:sqlite handle throws on use: the refusal did not leak the connection.
    expect(() => handle?.query("SELECT 1").get()).toThrow();
  });

  test("vec loaded and every table present: returns the handle", () => {
    const db = setupDb(join(dir, "nimbus.db"), {
      ensureVec: () => true,
      missingVec: () => [],
    });
    try {
      expect(db.query("SELECT 1 AS one").get()).toEqual({ one: 1 });
    } finally {
      db.close();
    }
  });
});
