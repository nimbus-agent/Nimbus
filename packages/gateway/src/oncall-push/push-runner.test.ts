import { describe, expect, test } from "bun:test";

import { DEFAULT_ONCALL_PUSH_CONFIG } from "../config/oncall-push-toml.ts";
import {
  markSynced,
  writeDeployment,
  writePagerdutyShift,
} from "../incident/__fixtures__/index-writers.ts";
import { writeJsmAlert } from "../incident/__fixtures__/trigger-writers.ts";
import { getByTriggerItem } from "../incident/incident-store.ts";
import { parseHeadlineBrief } from "./push-headline.ts";
import type { PushRecords } from "./push-runner.ts";
import { PushStore } from "./push-store.ts";
import {
  failingRecords,
  HOUR,
  resolver,
  setupPushRunnerTests,
  T0,
} from "./testing/push-runner.test-helpers.ts";

const scene = setupPushRunnerTests();
const { seedIncident, realRecords, makeRunner } = scene;

describe("push runner (PagerDuty, assembled as a record)", () => {
  test("a P1 assigned to the owner is selected as before; the stored brief IS the record", async () => {
    writeDeployment(scene.db, resolver, { service: "payments", startedAtMs: T0 - 30 * 60_000 });
    const { runner, delivered } = makeRunner();
    expect(await runner.run("pagerduty")).toEqual({
      selected: 1,
      ok: 1,
      failed: 0,
      notPushed: {},
    });
    const record = getByTriggerItem(scene.db, "pagerduty:PA");
    expect(record).not.toBeNull();
    const row = scene.store.get("pagerduty:PA");
    expect(row).toMatchObject({
      status: "ok",
      sessionId: `incident:${record?.id ?? ""}:v1`,
    });
    // the record's own text, then what is worked out as of this push
    const [text, ...rest] = (row?.briefMarkdown ?? "").split(
      "\n\n## Deployments that may matter\n",
    );
    expect(text).toBe(record?.markdown ?? "");
    expect(rest).toHaveLength(1);
    expect(rest[0]).toContain("30 min before");
    // the compatibility JSON parses with the headline's own parser: bound service and deployment
    const brief = parseHeadlineBrief(row?.briefJson ?? null);
    expect(brief?.nimbusServiceId).toBe("payments");
    expect(brief?.deployment).toMatchObject({ startedAtMs: T0 - 30 * 60_000 });
    expect(delivered.map((d) => d.row.incidentId)).toEqual(["pagerduty:PA"]);
    expect(scene.engineCalls).toEqual(["pagerduty:PA"]);
  });

  test("a second run pushes nothing (dedup), and a record that gains a version does not re-push", async () => {
    const { runner } = makeRunner();
    await runner.run("pagerduty");
    expect(await runner.run("pagerduty")).toEqual({ selected: 0, ok: 0, failed: 0, notPushed: {} });
    expect(scene.engineCalls).toHaveLength(1);
  });

  test("not a source / disabled / unresolved identity / not reconciled: skipped and nothing assembled", async () => {
    expect((await makeRunner().runner.run("github")).skipped).toBe("not_a_source");
    expect((await makeRunner().runner.run("jira")).skipped).toBe("not_a_source"); // default sources: pagerduty
    expect(
      (
        await makeRunner({
          config: { ...DEFAULT_ONCALL_PUSH_CONFIG, sources: ["jira"] },
        }).runner.run("pagerduty")
      ).skipped,
    ).toBe("not_a_source");
    expect(
      (
        await makeRunner({ config: { ...DEFAULT_ONCALL_PUSH_CONFIG, sources: [] } }).runner.run(
          "pagerduty",
        )
      ).skipped,
    ).toBe("not_a_source");
    expect((await makeRunner({ isEnabled: () => false }).runner.run("pagerduty")).skipped).toBe(
      "disabled",
    );
    expect(
      (await makeRunner({ resolveSelf: async () => null }).runner.run("pagerduty")).skipped,
    ).toBe("identity_unresolved");
    scene.store.reconcileEnabledState(false, T0);
    expect((await makeRunner().runner.run("pagerduty")).skipped).toBe("not_reconciled");
    expect(scene.engineCalls).toEqual([]);
  });

  test("isEnabled is read on every run, never cached at construction", async () => {
    let on = false;
    const { runner } = makeRunner({ isEnabled: () => on });
    expect((await runner.run("pagerduty")).skipped).toBe("disabled");
    on = true;
    expect(await runner.run("pagerduty")).toMatchObject({ selected: 1, ok: 1, failed: 0 });
  });

  test("an assembly that throws is a failed 'assembly:' row, stored once and never reselected", async () => {
    const { runner, delivered } = makeRunner({ records: failingRecords("lane exploded") });
    expect(await runner.run("pagerduty")).toMatchObject({ selected: 1, ok: 0, failed: 1 });
    expect(scene.store.get("pagerduty:PA")).toMatchObject({
      status: "failed",
      failureCode: "assembly: lane exploded",
      sessionId: null,
    });
    expect(delivered[0]?.row.status).toBe("failed");
    expect(await runner.run("pagerduty")).toMatchObject({ selected: 0 });
  });

  test("a non-Error throw is stringified and a long message is clipped", async () => {
    const records: PushRecords = {
      assembleNow: async () => {
        throw "y".repeat(700);
      },
    };
    await makeRunner({ records }).runner.run("pagerduty");
    expect(scene.store.get("pagerduty:PA")?.failureCode).toBe(`assembly: ${"y".repeat(500)}…`);
  });

  test("an item that vanished, and a record that was not stored, are failed rows with a clear code", async () => {
    await makeRunner({ records: { assembleNow: async () => ({ outcome: "missing" }) } }).runner.run(
      "pagerduty",
    );
    expect(scene.store.get("pagerduty:PA")?.failureCode).toBe(
      "assembly: the item is no longer indexed",
    );
    scene.store.pruneOlderThan(Number.MAX_SAFE_INTEGER);
    await makeRunner({
      records: {
        assembleNow: async () => ({
          outcome: "created",
          recordId: "inc_x",
          version: 1,
          status: "open",
          triggerItemId: "pagerduty:PA",
        }),
      },
    }).runner.run("pagerduty");
    expect(scene.store.get("pagerduty:PA")?.failureCode).toBe("assembly: no record was stored");
  });

  test("[incident] enabled = false never drops a page: the push assembles its own candidate on demand", async () => {
    // The runner never reads [incident]; its only dependency is the engine's assembleNow, which is
    // available whatever the automatic post-sync assembly does.
    expect(getByTriggerItem(scene.db, "pagerduty:PA")).toBeNull();
    const { runner } = makeRunner();
    expect(await runner.run("pagerduty")).toMatchObject({ ok: 1 });
    expect(getByTriggerItem(scene.db, "pagerduty:PA")).not.toBeNull();
  });

  test("single-flight: overlapping calls collapse into ONE trailing run that sees the new incident", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const firstEntered = new Promise<void>((r) => {
      entered = r;
    });
    const real = realRecords();
    const seen: string[] = [];
    let resolveSelfCalls = 0;
    const { runner } = makeRunner({
      records: {
        assembleNow: async (id) => {
          seen.push(id);
          if (seen.length === 1) {
            entered();
            await gate;
          }
          return real.assembleNow(id);
        },
      },
      resolveSelf: async () => {
        resolveSelfCalls += 1;
        return scene.personId;
      },
    });
    const first = runner.run("pagerduty");
    await firstEntered;
    seedIncident("PB");
    const second = runner.run("pagerduty");
    const third = runner.run("pagerduty");
    release();
    await Promise.all([first, second, third]);
    expect(seen).toEqual(["pagerduty:PA", "pagerduty:PB"]);
    expect(resolveSelfCalls).toBe(2);
  });

  test("lastRun reports the summary of the last completed run", async () => {
    const { runner } = makeRunner();
    expect(runner.lastRun()).toBeNull();
    await runner.run("pagerduty");
    expect(runner.lastRun()).toMatchObject({ selected: 1, ok: 1 });
  });

  test("an insert that throws on the 2nd incident still delivers the 1st row, then rejects", async () => {
    seedIncident("PB");
    class FlakyStore extends PushStore {
      private inserts = 0;
      override insert(...a: Parameters<PushStore["insert"]>): ReturnType<PushStore["insert"]> {
        this.inserts += 1;
        if (this.inserts === 2) throw new Error("disk full");
        return super.insert(...a);
      }
    }
    const { runner, delivered } = makeRunner({ store: new FlakyStore(scene.db) });
    await expect(runner.run("pagerduty")).rejects.toThrow("disk full");
    expect(delivered).toHaveLength(1);
    expect(scene.store.get(delivered[0]?.row.incidentId ?? "")).not.toBeNull();
  });

  test("a live disable mid-run stops before the next incident and still delivers the stored one", async () => {
    seedIncident("PB");
    let reads = 0;
    const isEnabled = () => {
      reads += 1;
      return reads <= 2;
    };
    const { runner, delivered } = makeRunner({ isEnabled });
    expect(await runner.run("pagerduty")).toMatchObject({ ok: 1, failed: 0 });
    expect(scene.engineCalls).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  test("a candidate pushed by someone else mid-run is skipped, not re-inserted", async () => {
    seedIncident("PB");
    const real = realRecords();
    const seen: string[] = [];
    const { runner, delivered } = makeRunner({
      records: {
        assembleNow: async (id) => {
          seen.push(id);
          if (seen.length === 1) {
            const other = id === "pagerduty:PA" ? "pagerduty:PB" : "pagerduty:PA";
            scene.store.insert(other, { status: "failed", sessionId: null, failureCode: "x" }, T0);
          }
          return real.assembleNow(id);
        },
      },
    });
    expect(await runner.run("pagerduty")).toMatchObject({ selected: 2, ok: 1, failed: 0 });
    expect(seen).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });
});

describe("widened sources, through the runner", () => {
  const WIDE = { ...DEFAULT_ONCALL_PUSH_CONFIG, sources: ["pagerduty", "jira"] };

  function proof(over: { isMe?: boolean; fetchedAtMs?: number } = {}): void {
    writePagerdutyShift(scene.db, {
      startMs: T0 - HOUR,
      endMs: T0 + HOUR,
      fetchedAtMs: over.fetchedAtMs ?? T0 - 60_000,
      isMe: over.isMe ?? true,
      serviceIds: ["PSVC"],
    });
  }

  test("a bound JSM P1 for a service the owner is on call for IS pushed, once, and its headline names no agent", async () => {
    markSynced(scene.db, "pagerduty", T0);
    const id = writeJsmAlert(
      scene.db,
      { id: "J1", openedAtMs: T0, priority: "P1", tags: ["payments"] },
      resolver,
    );
    await realRecords().assembleNow(id); // the engine's pass runs before the push
    proof();
    // the PagerDuty incident PA is also a candidate: this run pushes both
    const { runner, delivered } = makeRunner({ config: WIDE });
    const summary = await runner.run("jira");
    expect(summary).toMatchObject({ selected: 2, ok: 2 });
    expect(delivered.map((d) => d.incident.id).sort()).toEqual([id, "pagerduty:PA"].sort());
    expect(scene.store.get(id)?.status).toBe("ok");
    expect(await runner.run("jira")).toMatchObject({ selected: 0 });
  });

  test("not on call (the shift is someone else's), no shift data, stale data: not pushed, no row, counted by reason", async () => {
    const id = writeJsmAlert(
      scene.db,
      { id: "J1", openedAtMs: T0, priority: "P1", tags: ["payments"] },
      resolver,
    );
    await realRecords().assembleNow(id);
    const { runner } = makeRunner({ config: WIDE });
    scene.store.insert("pagerduty:PA", { status: "failed", sessionId: null, failureCode: "x" }, T0);
    expect((await runner.run("jira")).notPushed).toEqual({ no_oncall_data: 1 });
    proof({ isMe: false });
    expect((await runner.run("jira")).notPushed).toEqual({ owner_not_on_call: 1 });
    scene.db.run("DELETE FROM item WHERE type = 'oncall_shift'");
    proof({ fetchedAtMs: T0 - 2 * HOUR });
    expect((await runner.run("jira")).notPushed).toEqual({ stale_oncall_data: 1 });
    expect(scene.store.get(id)).toBeNull();
    // re-evaluation: once the owner goes on call the SAME record is pushed by the next run
    scene.db.run("DELETE FROM item WHERE type = 'oncall_shift'");
    proof();
    expect(await runner.run("jira")).toMatchObject({ selected: 1, ok: 1, notPushed: {} });
    expect(scene.store.get(id)?.status).toBe("ok");
  });
});
