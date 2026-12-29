import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeRunDir } from "../../util/rm-dir-with-retry.ts";
import { sweepStale } from "./run-dirs.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-run-dirs-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const NOW = 1_800_000_000_000;

/** A run directory with one file in it, last modified `ageMs` before `NOW`. */
function runDir(name: string, ageMs: number): string {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "out.json"), "{}");
  const at = new Date(NOW - ageMs);
  utimesSync(dir, at, at);
  return dir;
}

describe("sweepStale", () => {
  test("removes only the runs older than ten minutes", () => {
    const stale = runDir("stale", 11 * 60_000);
    const atLimit = runDir("at-limit", 10 * 60_000);
    const fresh = runDir("fresh", 1_000);
    sweepStale(root, NOW);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(atLimit)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  test("a run root that does not exist is nothing to sweep", () => {
    expect(() => sweepStale(join(root, "never-made"), NOW)).not.toThrow();
  });
});

describe("removeRunDir", () => {
  test("removes a run directory with its contents, and accepts one already gone", () => {
    const dir = runDir("done", 0);
    removeRunDir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(() => removeRunDir(dir)).not.toThrow();
  });
});
