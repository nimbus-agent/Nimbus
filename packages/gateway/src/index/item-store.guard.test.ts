import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { setGuardContext } from "../guard/guard-context.ts";
import {
  deleteAllItemsForService,
  deleteItemByPrimaryKey,
  upsertIndexedItem,
} from "./item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "./local-index.ts";
import { runIndexedSchemaMigrations } from "./migrations/runner.ts";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  setGuardContext({
    salt: new Uint8Array(32).fill(3),
    own: { domains: new Set(["acme.io"]), addresses: new Set() },
  });
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

const fpCount = (): number =>
  (db.query("SELECT COUNT(*) AS n FROM guard_fp").get() as { n: number }).n;

function putInvoice(): void {
  upsertIndexedItem(db, {
    service: "stripe",
    type: "invoice",
    externalId: "in_1",
    title: "Invoice",
    modifiedAt: 1,
    syncedAt: 1,
    metadata: { customer_email: "buyer@cust.com" },
  });
}

test("upserting a stripe invoice writes fingerprints", () => {
  putInvoice();
  expect(fpCount()).toBeGreaterThan(0);
  const emails = db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE kind = 'email'").get() as {
    n: number;
  };
  expect(emails.n).toBe(1);
});

test("deleteItemByPrimaryKey removes them", () => {
  putInvoice();
  db.run(
    "INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('stripe:in_1', 9, 1)",
  );
  deleteItemByPrimaryKey(db, "stripe:in_1");
  expect(fpCount()).toBe(0);
  expect((db.query("SELECT COUNT(*) AS n FROM guard_reveal").get() as { n: number }).n).toBe(0);
});

test("deleteAllItemsForService removes them and the reveal row", () => {
  putInvoice();
  db.run(
    "INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('stripe:in_1', 9, 1)",
  );
  deleteAllItemsForService(db, "stripe");
  expect(fpCount()).toBe(0);
  expect((db.query("SELECT COUNT(*) AS n FROM guard_reveal").get() as { n: number }).n).toBe(0);
});

test("a fingerprint failure never fails the upsert and marks the guard stale", () => {
  db.run("DROP TABLE guard_fp");
  putInvoice();
  expect((db.query("SELECT COUNT(*) AS n FROM item").get() as { n: number }).n).toBe(1);
  const stale = db.query("SELECT value FROM guard_meta WHERE key = 'stale'").get() as {
    value: string;
  } | null;
  expect(stale?.value).toBe("1");
});
