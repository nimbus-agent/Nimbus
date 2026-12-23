// The record of leases still to be revoked (I68): what it reads, and that it never overwrites what it cannot read.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type IacLease, IacLeaseRecord } from "./iac-jit-leases.ts";

const lease = (leaseId: string): IacLease => ({ leaseId, addr: "https://vault", expiresAt: 5 });
let dir: string;
let file: string;
let record: IacLeaseRecord;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-leases-"));
  file = join(dir, "state", "leases.json");
  record = new IacLeaseRecord(file);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const holds = (text: string): void => {
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(file, text);
};

test("leases are added, replaced by id and removed", () => {
  expect(record.read()).toEqual([]);
  record.add(lease("a"));
  record.add({ ...lease("b"), namespace: "team" });
  record.add({ ...lease("a"), expiresAt: 9 });
  expect(record.read()).toEqual([
    { ...lease("b"), namespace: "team" },
    { ...lease("a"), expiresAt: 9 },
  ]);
  record.remove(new Set(["b", "unknown"]));
  expect(record.read()).toEqual([{ ...lease("a"), expiresAt: 9 }]);
  expect(readdirSync(join(dir, "state"))).toEqual(["leases.json"]);
});

describe("a record that cannot be read", () => {
  test.each([
    ["not JSON", "{"],
    ["not a list", "{}"],
    ["an entry that is no object", "[1]"],
    ["no lease id", '[{"addr":"x","expiresAt":1}]'],
    ["no address", '[{"leaseId":"a","expiresAt":1}]'],
    ["no end", '[{"leaseId":"a","addr":"x"}]'],
    ["a namespace that is no text", '[{"leaseId":"a","addr":"x","expiresAt":1,"namespace":2}]'],
  ])("%s: nothing is added, and the file stays as it is", (_name, text) => {
    holds(text);
    expect(record.read()).toBeUndefined();
    expect(() => record.add(lease("b"))).toThrow("cannot be read");
    record.remove(new Set(["a"]));
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});

test("a record that cannot be written leaves no temporary file, and only adding says so", () => {
  holds("[]");
  rmSync(file);
  mkdirSync(join(file, "in-the-way"), { recursive: true });
  const reading = new (class extends IacLeaseRecord {
    override read(): IacLease[] {
      return [lease("a")];
    }
  })(file);
  expect(() => reading.add(lease("b"))).toThrow();
  reading.remove(new Set(["a"]));
  expect(readdirSync(join(dir, "state"))).toEqual(["leases.json"]);
});
