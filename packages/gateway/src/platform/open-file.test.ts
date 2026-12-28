import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { realPathOfOpen, syncFolder } from "./open-file.ts";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-open-file-")));
  writeFileSync(join(dir, "a"), "a");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("off Linux the path it was opened by is resolved", () => {
  expect(realPathOfOpen(-1, join(dir, "a"), "darwin")).toBe(join(dir, "a"));
});

test.skipIf(process.platform !== "linux")("on Linux the answer follows the open file", () => {
  const fd = openSync(join(dir, "a"), "r");
  try {
    renameSync(join(dir, "a"), join(dir, "b"));
    writeFileSync(join(dir, "a"), "another file under the old name");
    expect(realPathOfOpen(fd, join(dir, "a"))).toBe(join(dir, "b"));
  } finally {
    closeSync(fd);
  }
});

test("a folder is synced, or on Windows not even opened", () => {
  syncFolder(dir);
  expect(() => syncFolder(join(dir, "absent"), "win32")).not.toThrow();
  expect(() => syncFolder(join(dir, "absent"), "linux")).toThrow(/ENOENT/);
});
