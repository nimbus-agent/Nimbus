import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { dbRun } from "../db/write.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { markGuardStale } from "./fingerprints.ts";
import type { GuardContext } from "./guard-context.ts";
import { guardHash } from "./guard-hash.ts";
import { rebuildGuardFingerprints } from "./guard-rebuild.ts";
import { maskForAgent, STAND_IN_RE } from "./mask.ts";

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(7),
  own: { domains: new Set(["acme.io"]), addresses: new Set(["me@gmail.com"]) },
};
const NOW = 1_000_000;

let db: Database;

function addTicket(target: Database = db): void {
  target
    .query(
      "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Help', ?, ?, 1, 1)",
    )
    .run(
      "Please refund my order because the parcel vanished",
      JSON.stringify({
        requester_email: "jane@cust.com",
        customer_name: "Jane Doe",
        phone: "+1 415 555 0100",
      }),
    );
}

async function build(): Promise<void> {
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
}

beforeEach(async () => {
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  addTicket();
  await build();
});

afterEach(() => {
  db.close();
});

const reveal = (expiresAt: number): void => {
  dbRun(
    db,
    "INSERT OR REPLACE INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('zendesk:1', ?, ?)",
    [expiresAt, NOW],
  );
};

const SAMPLE = { a: "from Jane@cust.com", b: ["jane@cust.com", "Jane Doe", "bob@acme.io"] };

test("fingerprinted identifiers become numbered stand-ins; others stay", () => {
  expect(maskForAgent(db, CTX, SAMPLE, NOW)).toEqual({
    a: "from <customer-email-1>",
    b: ["<customer-email-1>", "<customer-name-1>", "bob@acme.io"],
  });
  // The input is not changed.
  expect(SAMPLE.a).toBe("from Jane@cust.com");
});

test("an unexpired reveal leaves the value unchanged; an expired one does not", () => {
  reveal(NOW + 1000);
  expect(maskForAgent(db, CTX, SAMPLE, NOW)).toEqual(SAMPLE);
  reveal(NOW - 1);
  expect(maskForAgent(db, CTX, SAMPLE, NOW)).toEqual({
    a: "from <customer-email-1>",
    b: ["<customer-email-1>", "<customer-name-1>", "bob@acme.io"],
  });
});

test("non-string values pass through unchanged", () => {
  const v = { n: 4155550100, z: null, t: true, f: false, list: [1, null, "Jane Doe"] };
  expect(maskForAgent(db, CTX, v, NOW)).toEqual({
    n: 4155550100,
    z: null,
    t: true,
    f: false,
    list: [1, null, "<customer-name-1>"],
  });
  expect(maskForAgent(db, CTX, 7, NOW)).toBe(7);
  expect(maskForAgent(db, CTX, null, NOW)).toBeNull();
});

test("a phone with and without its country code gets one stand-in; the longest span wins", () => {
  expect(
    maskForAgent(db, CTX, ["call +1 415 555 0100", "or 415-555-0100", "Jane Doe"], NOW),
  ).toEqual(["call <customer-phone-1>", "or <customer-phone-1>", "<customer-name-1>"]);
});

test("object keys are masked too, and stand-ins match STAND_IN_RE", () => {
  const out = maskForAgent(db, CTX, { "jane@cust.com": 1 }, NOW) as Record<string, number>;
  expect(Object.keys(out)).toEqual(["<customer-email-1>"]);
  expect(STAND_IN_RE.test(Object.keys(out)[0] ?? "")).toBe(true);
});

test("the owner's own address is never masked, even with a fingerprint", () => {
  dbRun(db, "INSERT INTO guard_fp (hash, kind, item_id) VALUES (?, 'email', 'zendesk:1')", [
    guardHash(CTX.salt, "email", "me@gmail.com"),
  ]);
  expect(maskForAgent(db, CTX, "me@gmail.com", NOW)).toBe("me@gmail.com");
});

test("2,000 distinct emails cost at most 6 read-only statements", async () => {
  const fresh = new Database(":memory:");
  try {
    runIndexedSchemaMigrations(fresh, CURRENT_SCHEMA_VERSION);
    addTicket(fresh);
    await rebuildGuardFingerprints(fresh, CTX, { liveContext: () => CTX });
    const emails = Array.from({ length: 1999 }, (_, i) => `user${i}@example.com`);
    emails.push("jane@cust.com");
    const changes = (): number =>
      (fresh.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    const q = spyOn(fresh, "query");
    const p = spyOn(fresh, "prepare");
    const out = maskForAgent(fresh, CTX, { emails }, NOW) as { emails: string[] };
    const sql = q.mock.calls.map((c) => String(c[0]));
    const prepared = p.mock.calls.length;
    q.mockRestore();
    p.mockRestore();
    expect(out.emails.at(-1)).toBe("<customer-email-1>");
    expect(out.emails[0]).toBe("user0@example.com");
    expect(sql.length + prepared).toBeLessThanOrEqual(6);
    expect(sql.filter((s) => s.includes("guard_fp")).length).toBe(4);
    expect(sql.every((s) => s.trimStart().startsWith("SELECT"))).toBe(true);
    expect(changes()).toBe(before);
  } finally {
    fresh.close();
  }
});

const OUT_OF_DATE_INPUT = [
  "call bob@other.org or +44 20 7946 0958 about the Pull Request",
  "  Alice Smith ",
  "a note from Alice Smith today",
  "me@gmail.com, ops@acme.io",
  "Jane Doe",
];
const OUT_OF_DATE_MASKED = [
  "call <customer-email-1> or <customer-phone-1> about the Pull Request",
  "  <customer-name-1> ",
  "a note from Alice Smith today",
  "me@gmail.com, ops@acme.io",
  "<customer-name-2>",
];

test("out of date (stale): every email, phone and whole-string name is masked, except the owner's", () => {
  expect(maskForAgent(db, CTX, OUT_OF_DATE_INPUT, NOW)).toEqual([
    OUT_OF_DATE_INPUT[0],
    OUT_OF_DATE_INPUT[1],
    OUT_OF_DATE_INPUT[2],
    OUT_OF_DATE_INPUT[3],
    "<customer-name-1>",
  ]);
  markGuardStale(db);
  expect(maskForAgent(db, CTX, OUT_OF_DATE_INPUT, NOW)).toEqual(OUT_OF_DATE_MASKED);
  // A reveal does not exempt anything while out of date.
  reveal(NOW + 1000);
  expect(maskForAgent(db, CTX, "Jane Doe", NOW)).toBe("<customer-name-1>");
  // A completed rebuild brings the fingerprint-only behaviour back at once (no stale cache).
  return build().then(() => {
    expect(maskForAgent(db, CTX, OUT_OF_DATE_INPUT[0], NOW)).toBe(OUT_OF_DATE_INPUT[0]);
  });
});

test("out of date (never built, a rebuild in progress, another salt): masks everything", async () => {
  const never = new Database(":memory:");
  runIndexedSchemaMigrations(never, CURRENT_SCHEMA_VERSION);
  expect(maskForAgent(never, CTX, OUT_OF_DATE_INPUT, NOW)).toEqual(OUT_OF_DATE_MASKED);
  never.close();

  const other: GuardContext = { salt: new Uint8Array(32).fill(8), own: CTX.own };
  expect(maskForAgent(db, other, OUT_OF_DATE_INPUT, NOW)).toEqual(OUT_OF_DATE_MASKED);

  // An interrupted rebuild leaves its flag and cursor.
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX, fresh: true, budgetMs: 0 });
  expect(maskForAgent(db, CTX, OUT_OF_DATE_INPUT, NOW)).toEqual(OUT_OF_DATE_MASKED);
});

test("the freshness read is cached: a second call issues no guard_meta statement", () => {
  const q = spyOn(db, "query");
  maskForAgent(db, CTX, "bob@other.org", NOW);
  const first = q.mock.calls.filter((c) => String(c[0]).includes("guard_meta")).length;
  maskForAgent(db, CTX, "bob@other.org", NOW);
  const both = q.mock.calls.filter((c) => String(c[0]).includes("guard_meta")).length;
  q.mockRestore();
  expect(first).toBeLessThanOrEqual(1);
  expect(both).toBe(first);
});

test("a value shared with an item that is not revealed stays masked", async () => {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('stripe:9', 'stripe', 'invoice', '9', 'Invoice', '', ?, 1, 1)",
  ).run(JSON.stringify({ email: "jane@cust.com" }));
  await build();
  reveal(NOW + 1000);
  expect(maskForAgent(db, CTX, "jane@cust.com", NOW)).toBe("<customer-email-1>");
});

test("shared and cyclic references are copied once; other objects pass through as they are", () => {
  const when = new Date(0);
  const shared = { who: "Jane Doe" };
  const cyclic: Record<string, unknown> = { shared, again: shared, when };
  cyclic["self"] = cyclic;
  const out = maskForAgent(db, CTX, cyclic, NOW) as Record<string, unknown>;
  expect(out["shared"]).toEqual({ who: "<customer-name-1>" });
  expect(out["again"]).toBe(out["shared"]);
  expect(out["self"]).toBe(out);
  expect(out["when"]).toBe(when);
});
