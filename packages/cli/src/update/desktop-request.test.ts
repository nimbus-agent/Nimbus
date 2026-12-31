import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newRequest,
  parseProgress,
  REQUEST_FILE,
  readProgress,
  removeProgress,
  withdrawRequest,
  writeRequest,
} from "./desktop-request.ts";

const ID = "0123456789abcdef0123456789abcdef";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-desktop-request-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the request file", () => {
  test("names an id, a version and a time, and only its owner can read it", () => {
    const request = newRequest("12.31.0", 1_800_000_000_000);
    expect(request.id).toMatch(/^[0-9a-f]{32}$/);
    expect(writeRequest(dir, request)).toBe(true);
    const path = join(dir, REQUEST_FILE);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      id: request.id,
      version: "12.31.0",
      requestedAt: 1_800_000_000_000,
    });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a request the app has not taken yet is not overwritten, an abandoned one is", () => {
    const first = newRequest("12.31.0", Date.now());
    expect(writeRequest(dir, first)).toBe(true);
    const second = newRequest("12.31.0", Date.now());
    expect(writeRequest(dir, second)).toBe(false);
    const path = join(dir, REQUEST_FILE);
    expect(readFileSync(path, "utf8")).toContain(first.id);

    const old = new Date(Date.now() - 180_000);
    utimesSync(path, old, old);
    expect(writeRequest(dir, second)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain(second.id);
  });

  test("it is made in a data folder that does not exist yet, and can be taken back once", () => {
    const fresh = join(dir, "Nimbus", "data");
    expect(writeRequest(fresh, newRequest("12.31.0", Date.now()))).toBe(true);
    expect(withdrawRequest(fresh)).toBe(true);
    expect(withdrawRequest(fresh)).toBe(false);
  });
});

describe("the progress file", () => {
  const line = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ id: ID, phase: "downloading", percent: 42, at: 5, ...over });

  test("is read for its own request only", () => {
    expect(readProgress(dir, ID)).toBeUndefined();
    const path = join(dir, `update-progress.${ID}.json`);
    writeFileSync(path, line());
    expect(readProgress(dir, ID)).toEqual({
      phase: "downloading",
      percent: 42,
      error: undefined,
      at: 5,
    });
    removeProgress(dir, ID);
    expect(existsSync(path)).toBe(false);
  });

  test("a half-written, foreign or malformed one is no news", () => {
    for (const text of [
      "",
      line().slice(0, 20),
      "null",
      "[]",
      line({ id: "f".repeat(32) }),
      line({ phase: "exploded" }),
      line({ at: "now" }),
    ]) {
      expect(parseProgress(text, ID)).toBeUndefined();
    }
  });
});
