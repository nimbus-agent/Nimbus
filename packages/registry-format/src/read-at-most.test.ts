import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAtMost } from "./read-at-most.ts";

const dir = mkdtempSync(join(tmpdir(), "read-at-most-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, bytes: Uint8Array): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

describe("readAtMost", () => {
  // Longer than one chunk, with a value that differs along it, so a chunk lost or repeated shows.
  const long = Uint8Array.from({ length: 150_000 }, (_, i) => i % 251);

  test("reads a whole file that fits, across chunks", () => {
    expect(readAtMost(file("long", long), long.length + 1)).toEqual(long);
  });

  test("stops at the limit", () => {
    expect(readAtMost(file("cut", long), 100_000)).toEqual(long.slice(0, 100_000));
  });

  test("reads an empty file as no bytes", () => {
    expect(readAtMost(file("empty", new Uint8Array()), 10)).toEqual(new Uint8Array());
  });

  test("throws for a file that is not there", () => {
    expect(() => readAtMost(join(dir, "absent"), 10)).toThrow("ENOENT");
  });
});
