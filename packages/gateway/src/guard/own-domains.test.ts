import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { GUARD_V119_SQL } from "../index/guard-v119-sql.ts";
import {
  isOwnSender,
  isPublicWebmail,
  loadOwnDomains,
  recordOwnAddress,
  resetOwnDomainWarningsForTests,
  resolveOwnDomains,
} from "./own-domains.ts";

function db(): Database {
  const d = new Database(":memory:");
  for (const sql of GUARD_V119_SQL) d.run(sql);
  return d;
}

describe("resolveOwnDomains", () => {
  test("domains from non-webmail addresses and config; webmail addresses only", () => {
    const own = resolveOwnDomains({
      gitEmail: "a@acme.io",
      recorded: ["me@gmail.com"],
      configured: ["acme.co.uk"],
    });
    expect([...own.domains].sort()).toEqual(["acme.co.uk", "acme.io"]);
    expect([...own.addresses].sort()).toEqual(["a@acme.io", "me@gmail.com"]);
    expect(own.domains.has("gmail.com")).toBe(false);
  });
  test("a recorded address adds only the address, never its domain", () => {
    const own = resolveOwnDomains({
      gitEmail: null,
      recorded: ["boss@acme-workspace.com"],
      configured: [],
    });
    expect([...own.addresses]).toEqual(["boss@acme-workspace.com"]);
    expect(own.domains.size).toBe(0);
    expect(isOwnSender(own, "other@acme-workspace.com")).toBe(false);
    expect(isOwnSender(own, "boss@acme-workspace.com")).toBe(true);
  });
  test("more webmail providers are public; two @ is not an email", () => {
    for (const d of ["yahoo.co.uk", "web.de", "pm.me", "comcast.net", "mail.ru"]) {
      expect(isPublicWebmail(d)).toBe(true);
    }
    const own = resolveOwnDomains({
      gitEmail: "a@b@acme.io",
      recorded: ["x@y@z.com"],
      configured: [],
    });
    expect(own.addresses.size).toBe(0);
  });
  test("configured entries: @ and *. stripped, bad ones warn by name", () => {
    const warnings: string[] = [];
    const own = resolveOwnDomains(
      {
        gitEmail: null,
        recorded: [],
        configured: ["@acme.io", "*.acme.org", "yahoo.com", "localhost", " "],
      },
      (m) => warnings.push(m),
    );
    expect([...own.domains].sort()).toEqual(["acme.io", "acme.org"]);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("yahoo.com");
    const w2: string[] = [];
    loadOwnDomains(db(), ["gmail.com"], null, (m) => w2.push(m));
    expect(w2[0]).toContain("gmail.com");
  });
  test("the default warner warns once per refused entry per process", () => {
    resetOwnDomainWarningsForTests();
    const orig = process.stderr.write.bind(process.stderr);
    const out: string[] = [];
    process.stderr.write = ((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      loadOwnDomains(db(), ["gmail.com"], null);
      loadOwnDomains(db(), ["gmail.com"], null);
      loadOwnDomains(db(), ["yahoo.com"], null);
    } finally {
      process.stderr.write = orig;
      resetOwnDomainWarningsForTests();
    }
    expect(out).toHaveLength(2);
    expect(out[0]).toContain("gmail.com");
  });
  test("a configured webmail domain is refused, junk ignored", () => {
    const own = resolveOwnDomains({
      gitEmail: null,
      recorded: ["nope"],
      configured: ["gmail.com", "GMX.de"],
    });
    expect(own.domains.size).toBe(0);
    expect(own.addresses.size).toBe(0);
  });
});

describe("isPublicWebmail", () => {
  test("list and gmx.*", () => {
    expect(isPublicWebmail("Gmail.com")).toBe(true);
    expect(isPublicWebmail("gmx.de")).toBe(true);
    expect(isPublicWebmail("gmx.co.uk")).toBe(true);
    expect(isPublicWebmail("acme.io")).toBe(false);
  });
});

describe("isOwnSender", () => {
  const own = resolveOwnDomains({
    gitEmail: "a@acme.io",
    recorded: ["me@gmail.com"],
    configured: [],
  });
  test("cases", () => {
    expect(isOwnSender(own, "x@acme.io")).toBe(true);
    expect(isOwnSender(own, "me@gmail.com")).toBe(true);
    expect(isOwnSender(own, "other@gmail.com")).toBe(false);
    expect(isOwnSender(own, "x@ACME.IO")).toBe(true);
    expect(isOwnSender(own, "not-an-email")).toBe(false);
  });
});

describe("recordOwnAddress / loadOwnDomains", () => {
  test("inserts once, lower-cases, ignores non-email", () => {
    const d = db();
    expect(recordOwnAddress(d, "  Me@Gmail.com ", "gmail")).toBe(true);
    expect(recordOwnAddress(d, "me@gmail.com", "gmail")).toBe(false);
    expect(recordOwnAddress(d, "junk", "gmail")).toBe(false);
    const own = loadOwnDomains(d, ["acme.io"], null);
    expect(own.addresses.has("me@gmail.com")).toBe(true);
    expect(own.domains.has("acme.io")).toBe(true);
    expect(d.query("SELECT COUNT(*) AS n FROM guard_own_address").get()).toEqual({ n: 1 });
  });
});
