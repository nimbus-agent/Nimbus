import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SyncScheduler } from "../sync/scheduler.ts";
import { isRootLoaded, recordLoadedRoots } from "./loaded-roots.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-loaded-roots-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const scheduler = (): SyncScheduler => ({}) as unknown as SyncScheduler;

test("only a folder that was there at start counts as loaded, per scheduler", () => {
  const s = scheduler();
  const gone = join(dir, "gone");
  recordLoadedRoots(s, [{ path: dir }, { path: gone }]);
  expect(isRootLoaded(s, dir)).toBe(true);
  expect(isRootLoaded(s, gone)).toBe(false);
  expect(isRootLoaded(s, join(dir, "other"))).toBe(false);
  expect(isRootLoaded(scheduler(), dir)).toBe(false);
  expect(isRootLoaded(undefined, dir)).toBe(false);
});

test.skipIf(process.platform !== "win32")("Windows ignores the case of the path", () => {
  const s = scheduler();
  recordLoadedRoots(s, [{ path: dir }]);
  expect(isRootLoaded(s, dir.toUpperCase())).toBe(true);
});
