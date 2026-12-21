import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { extractTextRuns } from "./extract.ts";
import { refreshItemFingerprints, refreshStoredItemFingerprints } from "./fingerprints.ts";
import {
  getGuardContext,
  resetGuardContextMemoryForTests,
  setGuardContext,
} from "./guard-context.ts";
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
    body: "jane@cust.com alpha beta gamma delta epsilon zeta eta",
  });
  expect(count("guard_fp", "kind = 'email'")).toBe(1);
  expect(count("guard_fp", "kind = 'text'")).toBe(3);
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

test("a failure part-way through leaves the previous fingerprints intact", () => {
  const base = { service: "zendesk", type: "ticket", title: "Help" };
  refreshItemFingerprints(db, "zendesk:1", { ...base, body: `jane@cust.com ${TEN_WORDS}` });
  const before = db.query("SELECT hash, kind FROM guard_fp ORDER BY kind, hash").all();
  db.run(
    "CREATE TRIGGER guard_fp_boom BEFORE INSERT ON guard_fp WHEN NEW.kind = 'text' BEGIN SELECT RAISE(ABORT, 'boom'); END",
  );
  expect(() =>
    refreshItemFingerprints(db, "zendesk:1", { ...base, body: `other@cust.com ${TEN_WORDS}` }),
  ).toThrow();
  expect(db.query("SELECT hash, kind FROM guard_fp ORDER BY kind, hash").all()).toEqual(before);
});

test("an unmarked item adds at most the sample cap to guard_common", () => {
  const long = Array.from({ length: 400 }, (_, i) => `w${String(i)}`).join(" ");
  refreshItemFingerprints(db, "github:2", {
    service: "github",
    type: "issue",
    title: "t",
    body: long,
  });
  expect(count("guard_common")).toBe(200);
});

test("refreshStoredItemFingerprints drops body-derived rows once the body is gone", () => {
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at, pinned) VALUES ('zendesk:9','zendesk','ticket','9','Help',?,1,1,0)",
    [`jane@cust.com ${TEN_WORDS}`],
  );
  refreshStoredItemFingerprints(db, ["zendesk:9"]);
  expect(count("guard_fp", "kind = 'email'")).toBe(1);
  db.run("UPDATE item SET body = NULL, body_preview = NULL WHERE id = 'zendesk:9'");
  refreshStoredItemFingerprints(db, ["zendesk:9"]);
  expect(count("guard_fp")).toBe(0);
});

test("a non-positive text-run limit returns no runs", () => {
  expect(extractTextRuns(TEN_WORDS, 0)).toEqual([]);
  expect(extractTextRuns(TEN_WORDS, -3)).toEqual([]);
});

test("a title that fills the cap leaves no room for the body", () => {
  const words = (n: number, p: string): string =>
    Array.from({ length: n }, (_, i) => `${p}${String(i)}`).join(" ");
  refreshItemFingerprints(db, "github:3", {
    service: "github",
    type: "issue",
    title: words(300, "t"),
    body: words(50, "b"),
  });
  expect(count("guard_common")).toBe(200);
});

test("a refresh after the context was cleared marks the guard stale", () => {
  setGuardContext(undefined);
  refreshItemFingerprints(db, "zendesk:1", { service: "zendesk", type: "ticket", title: "t" });
  const stale = db.query("SELECT value FROM guard_meta WHERE key = 'stale'").get() as {
    value: string;
  } | null;
  expect(stale?.value).toBe("1");
});

test("a process that never set a context stays quiet", () => {
  setGuardContext(undefined);
  resetGuardContextMemoryForTests();
  refreshItemFingerprints(db, "zendesk:1", { service: "zendesk", type: "ticket", title: "t" });
  expect(count("guard_meta")).toBe(0);
});
