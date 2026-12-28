import { expect, test } from "bun:test";

import { storageLines } from "./storage-lines.ts";

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const index = (total: number, empty: number, free: number | null, count = 0, bytes = 0) => ({
  indexSizeBytes: total,
  storage: { emptyBytes: empty, diskFreeBytes: free, putAside: { count, bytes } },
});

test("a normal index: its size, and the empty part when there is much of it", () => {
  expect(storageLines(index(300 * MB, 20 * MB, 50 * GB))).toEqual(["Database: 300 MB"]);
  expect(storageLines(index(1216 * MB, 398 * MB, 50 * GB))).toEqual([
    "Database: 1.2 GB, 398 MB of it empty",
  ]);
});

test("a large index, or a full disk, with space to give back names the command", () => {
  const advice = "  To give 500 MB back to the disk: nimbus stop, then nimbus db compact";
  expect(storageLines(index(3 * GB, 500 * MB, 50 * GB))).toContain(advice);
  expect(storageLines(index(900 * MB, 500 * MB, GB))).toEqual([
    "Database: 900 MB, 500 MB of it empty",
    "  Only 1.0 GB is free on its disk.",
    advice,
  ]);
});

test("a large index without empty space gets no advice that would not help", () => {
  expect(storageLines(index(3 * GB, 10 * MB, 50 * GB))).toEqual(["Database: 3.0 GB"]);
  expect(storageLines(index(3 * GB, 10 * MB, null))).toEqual(["Database: 3.0 GB"]);
});

test("databases that a restore put aside", () => {
  expect(storageLines(index(300 * MB, 0, null, 1, 200 * MB))[1]).toBe(
    "  1 old database from before a restore: 200 MB in the backups folder. Nimbus does not delete them.",
  );
  expect(storageLines(index(300 * MB, 0, null, 2, GB))[1]).toStartWith("  2 old databases");
});

test("an older gateway, or a wrong payload, prints nothing", () => {
  for (const bad of [
    null,
    [],
    "x",
    { indexSizeBytes: 5 },
    { indexSizeBytes: Number.NaN, storage: { emptyBytes: 1 } },
    { indexSizeBytes: 5, storage: { emptyBytes: -1 } },
  ]) {
    expect(storageLines(bad)).toEqual([]);
  }
});
