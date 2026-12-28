import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { createCompactionCheck } from "./vec-compaction-schedule.ts";

const db = new Database(":memory:");

test("a pass starts only when the worker is idle, and one at a time", async () => {
  let idle = false;
  const starts: number[] = [];
  let finish = (): void => {};
  const check = createCompactionCheck({
    db,
    isIdle: () => idle,
    now: () => 42,
    compact: async (_db, now) => {
      starts.push(now);
      await new Promise<void>((done) => {
        finish = done;
      });
      return undefined;
    },
  });
  await check();
  expect(starts).toEqual([]);
  idle = true;
  const first = check();
  await check();
  expect(starts).toEqual([42]);
  finish();
  await first;
  const second = check();
  expect(starts).toEqual([42, 42]);
  finish();
  await second;
});

test("a failed pass is swallowed and does not stop the next one", async () => {
  let calls = 0;
  const check = createCompactionCheck({
    db,
    isIdle: () => true,
    compact: async () => {
      calls += 1;
      throw new Error("database is locked");
    },
  });
  await check();
  await check();
  expect(calls).toBe(2);
});
