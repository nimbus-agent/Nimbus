import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { refreshStoredItemFingerprints } from "./fingerprints.ts";
import { reloadGuardOwnDomains, setGuardContext } from "./guard-context.ts";
import { refreshItemsFromOwnAddress, scheduleOwnAddressRefresh } from "./own-address-refresh.ts";
import { recordOwnAddress } from "./own-domains.ts";

let db: Database;

function addMail(id: string, service: string, from: string | null, authorId: string | null): void {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, author_id, metadata, modified_at, synced_at) VALUES (?, ?, 'email', ?, 'Hi', 'jane@cust.com hello', ?, ?, 1, 1)",
  ).run(id, service, id, authorId, JSON.stringify(from === null ? {} : { from }));
}

const rowsOf = (id: string): number =>
  (db.query("SELECT COUNT(*) AS n FROM guard_fp WHERE item_id = ?").get(id) as { n: number }).n;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  setGuardContext({
    salt: new Uint8Array(32).fill(3),
    own: { domains: new Set(), addresses: new Set() },
  });
  db.query(
    "INSERT INTO person (id, display_name, canonical_email) VALUES ('p:me', 'Me', 'me@gmail.com')",
  ).run();
  addMail("gm:1", "gmail", "Me <Me@Gmail.com>", null); // the owner's, before the address was known
  addMail("gm:2", "gmail", "Jane <jane@cust.com>", null); // a customer's
  addMail("ol:1", "outlook", null, "p:me"); // the owner's, by author person
  refreshStoredItemFingerprints(db, ["gm:1", "gm:2", "ol:1"]);
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

test("I3: a new own address re-fingerprints the mail sent from it, and only that", async () => {
  expect(rowsOf("gm:1")).toBeGreaterThan(0); // marked as a customer's before the address was known
  expect(rowsOf("ol:1")).toBeGreaterThan(0);
  expect(recordOwnAddress(db, "me@gmail.com", "gmail")).toBe(true);
  reloadGuardOwnDomains(db);
  const n = await refreshItemsFromOwnAddress(db, "me@gmail.com", 1);
  expect(n).toBe(2);
  expect(rowsOf("gm:1")).toBe(0);
  expect(rowsOf("ol:1")).toBe(0);
  expect(rowsOf("gm:2")).toBeGreaterThan(0);
});

test("I3: an empty address refreshes nothing; a failure marks the guard stale", async () => {
  expect(await refreshItemsFromOwnAddress(db, "  ")).toBe(0);
  const other = new Database(":memory:");
  other.close();
  await scheduleOwnAddressRefresh(other, "me@gmail.com"); // never throws
  db.run("DROP TABLE person");
  await scheduleOwnAddressRefresh(db, "me@gmail.com");
  expect(db.query("SELECT value FROM guard_meta WHERE key = 'stale'").get()).toEqual({
    value: "1",
  });
});
