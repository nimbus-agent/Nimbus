import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { refreshItemFingerprints } from "./fingerprints.ts";
import { getGuardContext, setGuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import type { OwnDomains } from "./own-domains.ts";

const SALT = new Uint8Array(32).fill(7);
const OWN: OwnDomains = { domains: new Set(["acme.io"]), addresses: new Set() };

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  setGuardContext({ salt: SALT, own: OWN });
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

function count(table: string, where = "1=1"): number {
  return (db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
}

const TEN_WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa";

test("a zendesk ticket gets one email row and three text rows", () => {
  refreshItemFingerprints(db, "zendesk:1", {
    service: "zendesk",
    type: "ticket",
    title: "Help",
    body: `Reach me at jane@cust.com. ${TEN_WORDS}`,
  });
  expect(count("guard_fp", "kind = 'email'")).toBe(1);
  expect(count("guard_fp", "kind = 'text'")).toBeGreaterThanOrEqual(3);
  const row = db.query("SELECT hash FROM guard_fp WHERE kind = 'email'").get() as {
    hash: Uint8Array;
  };
  expect([...row.hash]).toEqual([...guardHash(SALT, "email", "jane@cust.com")]);
});

test("a refresh without the email removes the email row", () => {
  const base = { service: "zendesk", type: "ticket", title: "Help" };
  refreshItemFingerprints(db, "zendesk:1", { ...base, body: `jane@cust.com ${TEN_WORDS}` });
  refreshItemFingerprints(db, "zendesk:1", { ...base, body: TEN_WORDS });
  expect(count("guard_fp", "kind = 'email'")).toBe(0);
  expect(count("guard_fp", "kind = 'text'")).toBe(3);
});

test("a name field is fingerprinted as a name", () => {
  refreshItemFingerprints(db, "stripe:1", {
    service: "stripe",
    type: "invoice",
    title: "Invoice",
    metadata: { customer_name: "Jane Doe" },
  });
  expect(count("guard_fp", "kind = 'name'")).toBe(1);
});

test("a github item adds to guard_common only", () => {
  refreshItemFingerprints(db, "github:1", {
    service: "github",
    type: "issue",
    title: "t",
    body: TEN_WORDS,
  });
  expect(count("guard_fp")).toBe(0);
  expect(count("guard_common")).toBe(3);
});

test("an own address in a customer item is not fingerprinted", () => {
  refreshItemFingerprints(db, "zendesk:2", {
    service: "zendesk",
    type: "ticket",
    title: "t",
    body: "me@acme.io and jane@cust.com",
  });
  expect(count("guard_fp", "kind = 'email'")).toBe(1);
});

test("with the context unset nothing is written", () => {
  setGuardContext(undefined);
  expect(getGuardContext()).toBeUndefined();
  refreshItemFingerprints(db, "zendesk:1", {
    service: "zendesk",
    type: "ticket",
    title: "t",
    body: `jane@cust.com ${TEN_WORDS}`,
  });
  expect(count("guard_fp")).toBe(0);
  expect(count("guard_common")).toBe(0);
});

test("reloadGuardOwnDomains picks up a newly recorded own address", async () => {
  const { reloadGuardOwnDomains } = await import("./guard-context.ts");
  const { recordOwnAddress } = await import("./own-domains.ts");
  expect(getGuardContext()?.own.addresses.has("me@gmail.com")).toBe(false);
  expect(recordOwnAddress(db, "me@gmail.com", "gmail")).toBe(true);
  reloadGuardOwnDomains(db);
  expect(getGuardContext()?.own.addresses.has("me@gmail.com")).toBe(true);
  expect(getGuardContext()?.salt).toEqual(SALT);
});
