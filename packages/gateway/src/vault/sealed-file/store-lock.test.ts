import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PlatformInitError } from "../../platform/errors.ts";
import { acquireStoreLock } from "./store-lock.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-store-lock-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("one holder at a time, and releasing twice is harmless", () => {
  const lock = acquireStoreLock(dir);
  expect(() => acquireStoreLock(dir)).toThrow(/Another Nimbus gateway/);
  lock.release();
  lock.release();
  acquireStoreLock(dir).release();
});

test("a lock file that cannot be opened is explained, not a raw database error", () => {
  mkdirSync(join(dir, "sealed.lock.db"));
  expect(() => acquireStoreLock(dir)).toThrow(PlatformInitError);
  expect(() => acquireStoreLock(dir)).toThrow(/cannot be locked \(\w+\)/);
  expect(() => acquireStoreLock(join(dir, "absent"))).toThrow(/cannot be locked/);
});
