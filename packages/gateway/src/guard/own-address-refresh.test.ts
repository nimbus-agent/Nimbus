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
  const n = await refreshItemsFromOwnAddress(db, "me@gmail.com", { pageSize: 1 });
  expect(n).toBe(2);
  expect(rowsOf("gm:1")).toBe(0);
  expect(rowsOf("ol:1")).toBe(0);
  expect(rowsOf("gm:2")).toBeGreaterThan(0);
});

test("I3: an empty address refreshes nothing; a failure is reported and marks the guard stale", async () => {
  expect(await refreshItemsFromOwnAddress(db, "  ")).toBe(0);
  const other = new Database(":memory:");
  other.close();
  await scheduleOwnAddressRefresh(other, "me@gmail.com"); // never throws
  db.run("DROP TABLE person");
  const errors: string[] = [];
  await scheduleOwnAddressRefresh(db, "me@gmail.com", (m) => errors.push(m));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("re-fingerprinting mail from a new own address failed");
  expect(db.query("SELECT value FROM guard_meta WHERE key = 'stale'").get()).toEqual({
    value: "1",
  });
});

test("only mail FROM the address is refreshed: a To or Cc mention is not", async () => {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('gm:3', 'gmail', 'email', 'gm:3', 'Hi', 'jane@cust.com hello', ?, 1, 1)",
  ).run(JSON.stringify({ from: "Jane <jane@cust.com>", to: "me@gmail.com", cc: "ME@gmail.com" }));
  refreshStoredItemFingerprints(db, ["gm:3"]);
  recordOwnAddress(db, "me@gmail.com", "gmail");
  reloadGuardOwnDomains(db);
  // gm:1 (From) and ol:1 (author) are the owner's; gm:2 and gm:3 only mention or do not mention it.
  expect(await refreshItemsFromOwnAddress(db, "Me@Gmail.com")).toBe(2);
  expect(rowsOf("gm:3")).toBeGreaterThan(0);
});

test("the person match ignores case in canonical_email", async () => {
  db.query("UPDATE person SET canonical_email = 'Me@Gmail.COM' WHERE id = 'p:me'").run();
  recordOwnAddress(db, "me@gmail.com", "gmail");
  reloadGuardOwnDomains(db);
  expect(await refreshItemsFromOwnAddress(db, "me@gmail.com")).toBe(2);
});

test("the refresh yields once a time slice is spent, and finishes", async () => {
  for (let i = 0; i < 6; i++) {
    db.query(
      "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES (?, 'gmail', 'email', ?, 'Hi', 'x', ?, 1, 1)",
    ).run(`gm:m${String(i)}`, `m${String(i)}`, JSON.stringify({ from: "me@gmail.com" }));
  }
  let yields = 0;
  let timerRan = false;
  setTimeout(() => {
    timerRan = true;
  }, 0);
  const n = await refreshItemsFromOwnAddress(db, "me@gmail.com", {
    pageSize: 1,
    sliceMs: 0,
    onYield: () => yields++,
  });
  expect(n).toBe(8); // gm:1, ol:1 and the six
  expect(yields).toBeGreaterThanOrEqual(8);
  expect(timerRan).toBe(true);
  let unsliced = 0;
  await refreshItemsFromOwnAddress(db, "me@gmail.com", {
    sliceMs: 60_000,
    onYield: () => unsliced++,
  });
  expect(unsliced).toBe(0);
});
