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
    // Four hash lookups, plus the one reveal read (it joins guard_fp for the revealed values).
    expect(sql.filter((s) => s.includes("guard_fp") && !s.includes("guard_reveal"))).toHaveLength(
      4,
    );
    expect(sql.filter((s) => s.includes("guard_reveal"))).toHaveLength(1);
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
  expect(first).toBe(1);
  expect(both).toBe(first);
});

// Owner decision 2026-12-22 (b): a reveal shows the record's values everywhere they appear, until it ends.
test("a revealed value is shown everywhere, also where another unrevealed record holds it", async () => {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('stripe:9', 'stripe', 'invoice', '9', 'Invoice', '', ?, 1, 1)",
  ).run(JSON.stringify({ email: "jane@cust.com", customer_name: "Bob Stone" }));
  await build();
  const value = ["jane@cust.com", "invoice for Jane Doe", "415-555-0100", "Bob Stone"];
  reveal(NOW + 1000);
  // zendesk:1's email, name and phone show; stripe:9's own other value stays hidden.
  expect(maskForAgent(db, CTX, value, NOW)).toEqual([
    "jane@cust.com",
    "invoice for Jane Doe",
    "415-555-0100",
    "<customer-name-1>",
  ]);
  // Once the reveal ends, every value is hidden again.
  expect(maskForAgent(db, CTX, value, NOW + 1000)).toEqual([
    "<customer-email-1>",
    "invoice for <customer-name-1>",
    "<customer-phone-1>",
    "<customer-name-2>",
  ]);
});

test("a revealed record's text runs are never exempted: only its email, phone and name values", async () => {
  reveal(NOW + 1000);
  const q = spyOn(db, "query");
  maskForAgent(db, CTX, "jane@cust.com", NOW);
  const sql = q.mock.calls.map((c) => String(c[0])).find((c) => c.includes("guard_reveal"));
  q.mockRestore();
  expect(sql).toContain("f.kind IN ('email', 'phone', 'name')");
});

test("shared and cyclic references are copied once; a Date becomes its JSON string", () => {
  const when = new Date(0);
  const shared = { who: "Jane Doe" };
  const cyclic: Record<string, unknown> = { shared, again: shared, when };
  cyclic["self"] = cyclic;
  const out = maskForAgent(db, CTX, cyclic, NOW) as Record<string, unknown>;
  expect(out["shared"]).toEqual({ who: "<customer-name-1>" });
  expect(out["again"]).toBe(out["shared"]);
  expect(out["self"]).toBe(out);
  expect(out["when"]).toBe(when.toJSON());
});

// Ruling T6-1: while out of date, a digit run joined to an identifier token is not a phone.
test("out of date: digit runs inside identifier tokens stay; phones in prose are masked", () => {
  markGuardStale(db);
  const kept = [
    "zendesk:123456789",
    "abc123456789",
    "https://x/tickets/1234567890",
    "id_5551234567",
    "order#123456789",
    "key=123456789",
    "ticket-123456789",
    "123456789-abc",
    "123456789.txt",
    // The accepted cost of the ruling: a phone glued to letters shows during a rebuild.
    "tel:5551234567",
  ];
  expect(maskForAgent(db, CTX, kept, NOW)).toEqual(kept);
  expect(
    maskForAgent(
      db,
      CTX,
      ["call +1 (555) 123-4567 today", "or 5551234567.", "(415) 555-0100", "+14155550100"],
      NOW,
    ),
  ).toEqual([
    // With and without the country code: one number, one stand-in.
    "call <customer-phone-1> today",
    "or <customer-phone-1>.",
    "<customer-phone-2>",
    "<customer-phone-2>",
  ]);
});

test("up to date: a fingerprinted phone is masked even inside a token", () => {
  expect(maskForAgent(db, CTX, "tel:4155550100", NOW)).toBe("tel:<customer-phone-1>");
});

// Ruling T6-2: while out of date a reveal exempts nothing, names in prose included.
test("out of date: a reveal does not exempt a fingerprinted name in prose", () => {
  reveal(NOW + 1000);
  expect(maskForAgent(db, CTX, "a note from Jane Doe today", NOW)).toBe(
    "a note from Jane Doe today",
  );
  markGuardStale(db);
  expect(maskForAgent(db, CTX, "a note from Jane Doe today", NOW)).toBe(
    "a note from <customer-name-1> today",
  );
});

class Ticket {
  readonly requester = "jane@cust.com";
  private readonly secretName = "Jane Doe";
  describe(): string {
    return this.secretName;
  }
}

test("class instances, Object.create objects and toJSON results are masked as JSON sees them", () => {
  const proto = { inherited: "jane@cust.com" };
  const derived = Object.create(proto) as Record<string, unknown>;
  derived["own"] = "jane@cust.com";
  const withToJson = { toJSON: () => ({ who: "Jane Doe", mail: "jane@cust.com" }) };
  const value = { t: new Ticket(), derived, withToJson, boxed: new String("jane@cust.com") };
  const out = maskForAgent(db, CTX, value, NOW);
  const wire = JSON.stringify(out);
  expect(wire).not.toContain("jane@cust.com");
  expect(wire).not.toContain("Jane Doe");
  expect(JSON.parse(wire)).toEqual({
    t: { requester: "<customer-email-1>", secretName: "<customer-name-1>" },
    derived: { own: "<customer-email-1>" },
    withToJson: { who: "<customer-name-1>", mail: "<customer-email-1>" },
    boxed: "<customer-email-1>",
  });
});

test("boxed primitives become what JSON.stringify makes of them", () => {
  const plain = [
    Object.assign(new Number(1), { valueOf: () => 2 }),
    Object.assign(new String("a"), { toString: () => "b", valueOf: () => "c" }),
    Object.assign(new Boolean(true), { valueOf: () => false }),
    new Number(Number.NaN),
    { [Symbol.toStringTag]: "String" },
  ];
  expect(JSON.stringify(maskForAgent(db, CTX, plain, NOW))).toBe(JSON.stringify(plain));
  const late = Object.assign(new String("x"), { toString: () => "jane@cust.com" });
  expect(maskForAgent(db, CTX, { late }, NOW)).toEqual({ late: "<customer-email-1>" });
});

test("a function or bigint with toJSON is masked as JSON sends it; a plain function is sent as JSON sends it", () => {
  const fn = Object.assign(() => "unused", { toJSON: () => "jane@cust.com" });
  const big = Object.assign(Object(10n) as object, { toJSON: () => "Jane Doe" });
  const value = { fn, big, plain: () => "jane@cust.com", list: [fn, () => 1, Symbol("s")] };
  const out = maskForAgent(db, CTX, value, NOW);
  // The copy holds no function, so serializing it calls no `toJSON` the masker did not see.
  expect(JSON.stringify(out)).toBe(
    JSON.stringify({
      fn: "<customer-email-1>",
      big: "<customer-name-1>",
      list: ["<customer-email-1>", null, null],
    }),
  );
  expect(JSON.stringify(value)).toContain("jane@cust.com"); // what the unmasked line would have carried
});

test("a __proto__ key survives, and keys that mask to one stand-in are both kept", () => {
  const value = JSON.parse(
    '{"__proto__": "jane@cust.com", "jane@cust.com": 1, "JANE@cust.com": 2, "<customer-email-1>": 3}',
  ) as Record<string, unknown>;
  const out = maskForAgent(db, CTX, value, NOW) as Record<string, unknown>;
  expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  expect(Object.keys(out)).toEqual([
    "__proto__",
    "<customer-email-1>",
    "<customer-email-1>#2",
    "<customer-email-1>#3",
  ]);
  expect(Object.getOwnPropertyDescriptor(out, "__proto__")?.value).toBe("<customer-email-1>");
  expect(Object.values(out).slice(1)).toEqual([1, 2, 3]);
});

test("phones that share their last 10 digits but differ get different stand-ins", () => {
  markGuardStale(db);
  expect(
    maskForAgent(
      db,
      CTX,
      // None of the four is a machine number (ruling F-4b: a bare 10-digit number is never one).
      ["+44 41 7946 0958", "+1 417 946 0958", "4179460958", "+444179460958"],
      NOW,
    ),
  ).toEqual([
    "<customer-phone-1>",
    "<customer-phone-2>",
    "<customer-phone-1>",
    "<customer-phone-1>",
  ]);
});

test("a sparse array keeps its holes as null, and later items keep their indices", () => {
  // biome-ignore lint/suspicious/noSparseArray: the hole is the case under test.
  const out = maskForAgent(db, CTX, ["Jane Doe", , "x"], NOW);
  expect(out).toEqual(["<customer-name-1>", null, "x"]);
  expect(JSON.stringify(out)).toBe('["<customer-name-1>",null,"x"]');
});

test("out of date: a phone in parentheses after a word is a phone, not an id", () => {
  markGuardStale(db);
  expect(maskForAgent(db, CTX, ["foo(5551234567)", "call(+1 555 123 4567)"], NOW)).toEqual([
    // The run is sliced from its opening parenthesis (extract.ts), so the stand-in replaces it too.
    "foo<customer-phone-1>)",
    "call<customer-phone-1>)",
  ]);
});

// Ruling F-4: numbers a machine wrote are not forced to phone stand-ins while out of date.
test("out of date: IPv4 quads, decimals, Slack ts and epoch ms in 2001-2100 stay", () => {
  markGuardStale(db);
  const kept = [
    "192.168.100.200",
    "host 10.200.100.250 is up",
    "1734876543.123456",
    "thread_ts=1734876543.123456",
    "12345678.9012",
    "at 1734876543210 ms",
    "1000000000000",
    "4133980799999",
  ];
  expect(maskForAgent(db, CTX, kept, NOW)).toEqual(kept);
  // Outside 2001-2100, or not bare, they are still phones.
  expect(
    maskForAgent(db, CTX, ["4155550100", "4133980800000", "+1734876543", "415.555.0100"], NOW),
  ).toEqual([
    "<customer-phone-1>",
    "<customer-phone-2>",
    "<customer-phone-3>",
    "<customer-phone-1>",
  ]);
});

// Ruling F-4b: a bare 10-digit number is a phone while out of date, even one that reads as epoch seconds.
test("out of date: a bare 10-digit US number such as 2125550100 is masked", () => {
  markGuardStale(db);
  expect(maskForAgent(db, CTX, ["2125550100", "call 2125550100 now", "1734876543"], NOW)).toEqual([
    "<customer-phone-1>",
    "call <customer-phone-1> now",
    "<customer-phone-2>",
  ]);
});

test("up to date: a fingerprinted number is masked even when it looks like a machine number", async () => {
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('crm:2', 'hubspot', 'contact', '2', 'C', '', ?, 1, 1)",
  ).run(JSON.stringify({ phone: "1734876543210" }));
  await build();
  expect(maskForAgent(db, CTX, "1734876543210", NOW)).toBe("<customer-phone-1>");
});

test("nothing to mask: the copy is returned without a second walk", () => {
  const v = { a: ["plain", 1], b: "text" };
  const out = maskForAgent(db, CTX, v, NOW);
  expect(out).toEqual(v);
  expect(out).not.toBe(v);
});
