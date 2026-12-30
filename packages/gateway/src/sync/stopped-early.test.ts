import { describe, expect, test } from "bun:test";
import { persistedConnectorStatuses } from "../index/local-index/connector-state.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { SyncScheduler } from "./scheduler.ts";
import { deleteSchedulerStateRow } from "./scheduler-store.ts";
import { recordStoppedEarly, stoppedEarlyOf } from "./stopped-early.ts";
import { testContext } from "./testing/scheduler.test-helpers.ts";
import { type SyncResult, syncNoopResult } from "./types.ts";

describe("a sync that did not read everything", () => {
  async function setup(outcomes: ReadonlyArray<string | undefined | Error>) {
    const db = openMemoryIndexDatabase();
    const sched = new SyncScheduler(testContext(db));
    let run = 0;
    sched.register({
      serviceId: "made_up",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        const outcome = outcomes[run];
        run += 1;
        if (outcome instanceof Error) throw outcome;
        return { ...syncNoopResult(null, 0), ...(outcome ? { truncated: outcome } : {}) };
      },
    });
    const shown = () => [
      sched.getStatus("made_up")[0]?.stoppedEarly,
      persistedConnectorStatuses(db, "made_up")[0]?.stoppedEarly,
    ];
    return { db, sched, shown };
  }

  test("is named in the status until one reads to the end; a failed one changes nothing", async () => {
    const { sched, shown } = await setup(["azure_page_cap", new Error("down"), undefined]);
    await sched.forceSync("made_up");
    expect(shown()).toEqual(["azure page cap", "azure page cap"]);
    await sched.forceSync("made_up").catch(() => {});
    expect(shown()).toEqual(["azure page cap", "azure page cap"]);
    await sched.forceSync("made_up");
    expect(shown()).toEqual([undefined, undefined]);
    sched.stop();
  });

  test("leaves nothing behind when the connector is removed, also during the run", async () => {
    const { db, sched } = await setup(["page cap"]);
    await sched.forceSync("made_up");
    sched.stop();
    expect(stoppedEarlyOf(db, "made_up")).toEqual({ stoppedEarly: "page cap" });
    deleteSchedulerStateRow(db, "made_up");
    expect(stoppedEarlyOf(db, "made_up")).toEqual({});
    recordStoppedEarly(db, "made_up", "page cap");
    expect(stoppedEarlyOf(db, "made_up")).toEqual({});
  });
});
