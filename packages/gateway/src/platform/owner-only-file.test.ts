import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OwnerOnlyFileError, ownerOnlyFiles } from "./owner-only-file.ts";
import { verifyOwnerOnlyFileWin32, writeOwnerOnlyFileWin32 } from "./win32-owner-only-file.ts";

const posixOnly = test.skipIf(process.platform === "win32");

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-owner-only-pal-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ownerOnlyFiles (PAL)", () => {
  test("the win32 arm creates the directory and uses the advapi32 create/verify", () => {
    const files = ownerOnlyFiles("win32");
    const dir = join(root, "a", "b");
    files.prepareDir(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(files.create).toBe(writeOwnerOnlyFileWin32);
    expect(files.verify).toBe(verifyOwnerOnlyFileWin32);
  });

  posixOnly("the POSIX arm creates 0600 files exclusively and verifies them", () => {
    const files = ownerOnlyFiles(process.platform);
    const dir = join(root, "d");
    files.prepareDir(dir);
    const p = join(dir, "k");
    files.create(p, "x");
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(files.verify(p)).toBe(true);
    expect(() => files.create(p, "y")).toThrow();
    expect(files.verify(join(dir, "missing"))).toBe(false);
  });

  posixOnly("the POSIX arm refuses a directory that is a file, or another user's", () => {
    const notDir = join(root, "f");
    writeFileSync(notDir, "x");
    expect(() => ownerOnlyFiles(process.platform).prepareDir(notDir)).toThrow();
    const other = ownerOnlyFiles(process.platform, { uid: (process.getuid?.() ?? 0) + 4242 });
    expect(() => other.prepareDir(join(root, "o"))).toThrow(OwnerOnlyFileError);
    expect(existsSync(join(root, "o"))).toBe(true);
  });
});
