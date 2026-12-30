import { describe, expect, test } from "bun:test";
import { silentSyncContextExtras } from "../connectors/connector-sync-test-helpers.ts";
import { ErasedDuringRunError } from "../db/erasure-watch.ts";
import { syncPassCursorSuccess } from "./pass-cursor-sync-result.ts";
import { stoppableRun, stoppableSync } from "./stoppable-run.ts";
import type { SyncContext } from "./types.ts";

const ctx = silentSyncContextExtras() as SyncContext;
const result = syncPassCursorSuccess(0, 0, "next", 3);

/** A run that waits until it is stopped, and then ends as an interrupted command does. */
const untilStopped = (_ctx: SyncContext, _cursor: string | null, signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("the command was ended")));
  });

describe("stoppableSync", () => {
  test("hands the cursor in and the run's own result out", async () => {
    const seen: (string | null)[] = [];
    const { sync } = stoppableSync((_ctx, cursor) => {
      seen.push(cursor);
      return Promise.resolve(result);
    });
    expect(await sync(ctx, "before")).toBe(result);
    expect(seen).toEqual(["before"]);
  });

  test("a failure is the run's own", async () => {
    const { sync } = stoppableSync(() => Promise.reject(new Error("no")));
    await expect(sync(ctx, null)).rejects.toThrow("no");
  });

  test("stopped in mid-run: the cursor stays, nothing is reported, and no later run begins", async () => {
    let runs = 0;
    const s = stoppableSync((...args) => {
      runs += 1;
      return untilStopped(...args);
    });
    const running = s.sync(ctx, "before");
    await s.stop();
    expect(await running).toMatchObject({ cursor: "before", itemsUpserted: 0 });
    expect(await s.sync(ctx, "before")).toMatchObject({ cursor: "before", itemsUpserted: 0 });
    expect(runs).toBe(1);
  });

  test("removed in mid-run, it runs again when it is connected again", async () => {
    let first = true;
    const s = stoppableSync((...args) => {
      if (!first) return Promise.resolve(result);
      first = false;
      return untilStopped(...args);
    });
    const running = s.sync(ctx, null);
    await s.abortForRemoval();
    await running;
    expect(await s.sync(ctx, null)).toBe(result);
  });

  test("rows erased under the run are no failure", async () => {
    const { sync } = stoppableSync(() => Promise.reject(new ErasedDuringRunError("x")));
    expect(await sync(ctx, "before")).toMatchObject({ cursor: "before", itemsUpserted: 0 });
  });
});

test("stoppableRun, for a run without a result, keeps the cursor", async () => {
  let ran = false;
  const { sync } = stoppableRun(async () => {
    ran = true;
  });
  expect(await sync(ctx, "before")).toMatchObject({ cursor: "before", itemsUpserted: 0 });
  expect(ran).toBe(true);
});
