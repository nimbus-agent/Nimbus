import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  currentUserSidString,
  verifyOwnerOnlyFileWin32,
  writeOwnerOnlyFileWin32,
} from "./win32-owner-only-file.ts";

describe.skipIf(process.platform !== "win32")("owner-only file (Windows)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-owner-only-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("the SID string looks like S-1-5-…", () => {
    expect(currentUserSidString()).toMatch(/^S-1-5-\d+(-\d+)+$/);
  });

  test("a written file verifies as owner-only and holds the contents", () => {
    const p = join(dir, "k.key");
    writeOwnerOnlyFileWin32(p, "ab".repeat(32));
    expect(readFileSync(p, "utf8")).toBe("ab".repeat(32));
    expect(verifyOwnerOnlyFileWin32(p)).toBe(true);
  });

  test("empty contents make an empty owner-only file", () => {
    const p = join(dir, "empty");
    writeOwnerOnlyFileWin32(p, "");
    expect(readFileSync(p, "utf8")).toBe("");
    expect(verifyOwnerOnlyFileWin32(p)).toBe(true);
  });

  test("an existing file is never overwritten (CREATE_NEW)", () => {
    const p = join(dir, "k.key");
    writeFileSync(p, "planted");
    expect(() => writeOwnerOnlyFileWin32(p, "ab".repeat(32))).toThrow();
    expect(readFileSync(p, "utf8")).toBe("planted");
  });

  test("a file with an inherited ACL does not verify", () => {
    const p = join(dir, "plain.txt");
    writeFileSync(p, "x");
    expect(verifyOwnerOnlyFileWin32(p)).toBe(false);
  });

  test("a missing file does not verify", () => {
    expect(verifyOwnerOnlyFileWin32(join(dir, "nope"))).toBe(false);
  });
});
