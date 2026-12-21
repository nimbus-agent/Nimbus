import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { markGuardStale } from "./fingerprints.ts";
import type { GuardContext } from "./guard-context.ts";
import {
  guardNeedsRebuild,
  guardSaltId,
  guardStatus,
  rebuildGuardFingerprints,
  readGuardMeta,
} from "./guard-rebuild.ts";

const SALT = new Uint8Array(32).fill(7);
const CTX: GuardContext = {
  salt: SALT,
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const TEN_WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa";

let db: Database;

function addItem(id: string, service: string, type: string, body: string): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES (?, ?, ?, ?, ?, ?, 1, 1)",
  ).run(id, service, type, id, "Title", body);
}

function count(table: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  addItem("zd:1", "zendesk", "ticket", `jane@cust.com ${TEN_WORDS}`);
  addItem("gh:1", "github", "issue", "zeta words here for the first issue of this repo today");
  addItem("gh:2", "github", "issue", "another words here for the second issue of this repo today");
});

afterEach(() => db.close());

test("a rebuild over three items marks the zendesk one and sets built_at and salt_id", () => {
  const seen: Array<[number, number]> = [];
  const res = rebuildGuardFingerprints(db, CTX, {
    batchSize: 2,
    onProgress: (d, t) => seen.push([d, t]),
  });
  expect(res).toEqual({ items: 3, marked: 1 });
  expect(readGuardMeta(db, "built_at")).not.toBeNull();
  expect(readGuardMeta(db, "salt_id")).toBe(guardSaltId(SALT));
  expect(seen).toEqual([
    [2, 3],
    [3, 3],
  ]);
  expect(count("guard_fp")).toBeGreaterThan(0);
  expect(count("guard_common")).toBeGreaterThan(0);
});

test("a rebuild drops rows of deleted items and clears the stale mark", () => {
  rebuildGuardFingerprints(db, CTX);
  db.query("INSERT INTO guard_fp (hash, kind, item_id) VALUES (x'00', 'email', 'gone')").run();
  markGuardStale(db);
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  rebuildGuardFingerprints(db, CTX);
  expect(count("guard_fp")).toBe(
    (db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = 'zd:1'").get() as { n: number })
      .n,
  );
  expect(readGuardMeta(db, "stale")).toBeNull();
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
});

test("a cancelled rebuild leaves the previous rows untouched", () => {
  rebuildGuardFingerprints(db, CTX);
  const before = count("guard_fp");
  const ctrl = new AbortController();
  expect(() =>
    rebuildGuardFingerprints(db, CTX, {
      batchSize: 1,
      signal: ctrl.signal,
      onProgress: () => ctrl.abort(),
    }),
  ).toThrow("ERR_GUARD_REBUILD_CANCELLED");
  expect(count("guard_fp")).toBe(before);
});

test("a rebuild is needed when never built, stale, or under another salt", () => {
  expect(guardNeedsRebuild(db, SALT)).toBe(true);
  rebuildGuardFingerprints(db, CTX);
  expect(guardNeedsRebuild(db, SALT)).toBe(false);
  expect(guardNeedsRebuild(db, new Uint8Array(32).fill(8))).toBe(true);
});

test("status reports counts only", () => {
  expect(guardStatus(db, CTX.own).builtAt).toBeNull();
  rebuildGuardFingerprints(db, CTX);
  db.query("INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('zd:1', ?, 1)").run(
    Date.now() + 60_000,
  );
  const s = guardStatus(db, CTX.own);
  expect(s.builtAt).not.toBeNull();
  expect(s.stale).toBe(false);
  expect(s.markedItems).toBe(1);
  expect(s.fingerprints.email).toBe(1);
  expect(s.fingerprints.text).toBeGreaterThan(0);
  expect(s.ownDomains).toEqual(["acme.io"]);
  expect(s.reveals).toBe(1);
  expect(JSON.stringify(s)).not.toContain("zd:1");
});
