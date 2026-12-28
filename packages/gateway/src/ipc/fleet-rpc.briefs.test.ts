import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_FLEET_CONFIG,
  type NimbusFleetJobToml,
  type NimbusFleetToml,
} from "../config/fleet-toml.ts";
import { FleetStore } from "../fleet/fleet-store.ts";
import { FLEET_SUBJECTS_V63_SQL } from "../index/fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../index/fleet-v60-sql.ts";
import {
  dispatchFleetRpc,
  type FleetRpcCtx,
  FleetRpcError,
  MAX_BRIEFS_LIMIT,
} from "./fleet-rpc.ts";

describe("fleet.list / fleet.briefs / fleet.show over a real store", () => {
  let db: Database;
  let store: FleetStore;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    db.exec(FLEET_V60_SQL);
    for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
    store = new FleetStore(db);
  });

  const jobs: readonly NimbusFleetJobToml[] = [
    {
      name: "morning_catchup",
      agent: "catchup",
      intervalSeconds: 3600,
      params: {},
      digestMinDelta: 1,
      sweep: null,
    },
  ];
  const config: NimbusFleetToml = DEFAULT_FLEET_CONFIG;

  function ctx(now: number, over?: Partial<FleetRpcCtx>): FleetRpcCtx {
    return {
      scheduler: undefined,
      store,
      hostActivity: { probe: async () => ({ power: "ac", idleMs: 0, source: "measured" }) },
      config,
      jobs,
      now: () => now,
      ...over,
    };
  }

  test("fleet.list reports every configured job, with null state before it has ever run", async () => {
    const out = await dispatchFleetRpc("fleet.list", {}, ctx(0));
    expect(out).toMatchObject({ kind: "hit" });
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect(out.value).toEqual({
      jobs: [
        {
          name: "morning_catchup",
          agent: "catchup",
          intervalSeconds: 3600,
          state: null,
          sweep: null,
          layer: null,
        },
      ],
      disabled: [],
    });
  });

  test("fleet.list surfaces the job's recorded state once it has run", async () => {
    store.recordJobSuccess("morning_catchup", 500);
    const out = await dispatchFleetRpc("fleet.list", {}, ctx(0));
    if (out.kind !== "hit") throw new Error("expected a hit");
    const entry = (out.value as { jobs: Array<{ state: unknown }> }).jobs[0];
    expect(entry?.state).toMatchObject({ jobId: "morning_catchup", lastSuccessAt: 500 });
  });

  test("fleet.briefs and fleet.show exclude an expired brief the row still holds", async () => {
    const runId = store.openRun({
      startedAt: 0,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    const id = store.recordBrief({
      runId,
      jobId: "morning_catchup",
      subjectKey: "morning_catchup",
      agentMethod: "agents.catchup",
      briefMarkdown: "# hi",
      findingsJson: "{}",
      synthesisJson: null,
      createdAt: 0,
      expiresAt: 1000,
    });

    const before = await dispatchFleetRpc("fleet.briefs", {}, ctx(500));
    if (before.kind !== "hit") throw new Error("expected a hit");
    expect((before.value as { briefs: unknown[] }).briefs).toHaveLength(1);

    const showBefore = await dispatchFleetRpc("fleet.show", { id }, ctx(500));
    if (showBefore.kind !== "hit") throw new Error("expected a hit");
    expect((showBefore.value as { brief: { id: string } | null }).brief?.id).toBe(id);

    const after = await dispatchFleetRpc("fleet.briefs", {}, ctx(2000));
    if (after.kind !== "hit") throw new Error("expected a hit");
    expect((after.value as { briefs: unknown[] }).briefs).toHaveLength(0);

    const showAfter = await dispatchFleetRpc("fleet.show", { id }, ctx(2000));
    if (showAfter.kind !== "hit") throw new Error("expected a hit");
    expect((showAfter.value as { brief: unknown }).brief).toBeNull();
  });

  test("fleet.briefs without a store throws rather than returning an empty list", async () => {
    await expect(
      dispatchFleetRpc("fleet.briefs", {}, ctx(0, { store: undefined })),
    ).rejects.toThrow(FleetRpcError);
  });

  test("fleet.show requires a non-empty id", async () => {
    await expect(dispatchFleetRpc("fleet.show", {}, ctx(0))).rejects.toThrow(FleetRpcError);
  });

  test("fleet.briefs rejects limit: 0 rather than silently returning an empty page", async () => {
    // The IPC boundary is the trust boundary, not the CLI: a caller-supplied 0 must not be
    // indistinguishable from "no briefs exist" (SQLite's LIMIT 0 would otherwise do exactly that).
    await expect(dispatchFleetRpc("fleet.briefs", { limit: 0 }, ctx(0))).rejects.toThrow(
      FleetRpcError,
    );
  });

  test("fleet.briefs rejects a negative limit", async () => {
    await expect(dispatchFleetRpc("fleet.briefs", { limit: -1 }, ctx(0))).rejects.toThrow(
      FleetRpcError,
    );
  });

  function seedBrief(jobId: string, subjectKey: string, createdAt: number): void {
    const runId = store.openRun({
      startedAt: createdAt,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    store.recordBrief({
      runId,
      jobId,
      subjectKey,
      agentMethod: "agents.oncall",
      briefMarkdown: "x",
      findingsJson: "{}",
      synthesisJson: null,
      createdAt,
      expiresAt: createdAt + 86_400_000,
    });
  }

  const sweepJob: NimbusFleetJobToml = {
    name: "bus",
    agent: "ownership",
    intervalSeconds: 86_400,
    params: {},
    digestMinDelta: 1,
    sweep: { kind: "paths", maxSubjects: 20, pathPrefix: "src/" },
  };

  test("fleet.briefs filters by subjectKey", async () => {
    seedBrief("nightly", "services:checkout", 1000);
    seedBrief("nightly", "services:billing", 1001);
    const r = await dispatchFleetRpc(
      "fleet.briefs",
      { subjectKey: "services:checkout" },
      ctx(2000),
    );
    expect(r.kind).toBe("hit");
    const briefs = (r as { value: { briefs: Array<{ subjectKey: string }> } }).value.briefs;
    expect(briefs.map((b) => b.subjectKey)).toEqual(["services:checkout"]);
  });

  test("fleet.briefs refuses an empty subjectKey", async () => {
    await expect(dispatchFleetRpc("fleet.briefs", { subjectKey: "" }, ctx(2000))).rejects.toThrow(
      /subjectKey must be a non-empty string/,
    );
  });

  test("fleet.list reports sweep config and state; config-named jobs report sweep: null", async () => {
    store.recordSweepEnumeration("bus", { kind: "paths", subjectsTotal: 60, emptyReason: null });
    const r = await dispatchFleetRpc("fleet.list", {}, ctx(2000, { jobs: [...jobs, sweepJob] }));
    const listed = (r as { value: { jobs: Array<{ name: string; sweep: unknown }> } }).value.jobs;
    expect(listed.find((j) => j.name === "bus")?.sweep).toEqual({
      kind: "paths",
      maxSubjects: 20,
      pathPrefix: "src/",
      subjectsTotal: 60,
      cursor: null,
      emptyReason: null,
      // ceil(60 / 20) = 3 runs × 1 day = 3 days, inside the default 14-day retention
      rotationExceedsRetention: false,
    });
    expect(listed.find((j) => j.name === "morning_catchup")?.sweep).toBeNull();
  });

  test("fleet.list flags a rotation longer than retention, and null before any enumeration", async () => {
    type Listed = { value: { jobs: Array<{ sweep: { rotationExceedsRetention: unknown } }> } };
    const r1 = (await dispatchFleetRpc(
      "fleet.list",
      {},
      ctx(2000, { jobs: [sweepJob] }),
    )) as Listed;
    expect(r1.value.jobs[0]?.sweep.rotationExceedsRetention).toBeNull();
    store.recordSweepEnumeration("bus", { kind: "paths", subjectsTotal: 400, emptyReason: null });
    const r2 = (await dispatchFleetRpc(
      "fleet.list",
      {},
      ctx(2000, { jobs: [sweepJob] }),
    )) as Listed;
    expect(r2.value.jobs[0]?.sweep.rotationExceedsRetention).toBe(true); // 20 runs = 20 days > 14
  });

  test("fleet.list reports NOTHING from a previous sweep kind's persisted state", async () => {
    // `recordSweepEnumeration` resets the cursor on a kind change, but `subjects_total` and
    // `empty_reason` survive until the NEW kind enumerates successfully — and a failed enumeration
    // never replaces them. Reporting those under the new kind would state a total the new corpus
    // never had, and derive a rotation warning from it.
    store.recordSweepEnumeration("bus", {
      kind: "paths",
      subjectsTotal: 400,
      emptyReason: "stale reason from the paths sweep",
    });
    store.advanceSweepCursor("bus", "paths", "paths:file:/r:a.ts");

    const switched: NimbusFleetJobToml = {
      ...sweepJob,
      sweep: { kind: "services", maxSubjects: 20, pathPrefix: null },
    };
    const r = (await dispatchFleetRpc("fleet.list", {}, ctx(2000, { jobs: [switched] }))) as {
      value: {
        jobs: Array<{
          sweep: {
            kind: string;
            subjectsTotal: unknown;
            cursor: unknown;
            emptyReason: unknown;
            rotationExceedsRetention: unknown;
          };
        }>;
      };
    };
    const sweep = r.value.jobs[0]?.sweep;
    expect(sweep?.kind).toBe("services");
    expect(sweep?.subjectsTotal).toBeNull();
    expect(sweep?.cursor).toBeNull();
    expect(sweep?.emptyReason).toBeNull();
    expect(sweep?.rotationExceedsRetention).toBeNull();
  });

  test('fleet.briefs caps an oversized limit at MAX_BRIEFS_LIMIT, not just "does not throw"', async () => {
    // Seeding only 3 rows and asserting 3 come back (the previous version of this test) passes
    // identically whether or not the clamp exists — 3 rows is 3 rows either way, so that assertion
    // could not have detected a removed clamp. Seeding MORE rows than MAX_BRIEFS_LIMIT and
    // asserting the EXACT clamped count is what makes an absent clamp observable: without it, all
    // MAX_BRIEFS_LIMIT + 50 rows would come back instead of exactly MAX_BRIEFS_LIMIT.
    const runId = store.openRun({
      startedAt: 0,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    const seeded = MAX_BRIEFS_LIMIT + 50;
    for (let i = 0; i < seeded; i++) {
      store.recordBrief({
        runId,
        jobId: `j${i}`,
        subjectKey: `j${i}`,
        agentMethod: "agents.catchup",
        briefMarkdown: "x",
        findingsJson: "{}",
        synthesisJson: null,
        createdAt: i,
        expiresAt: 10_000,
      });
    }
    const out = await dispatchFleetRpc("fleet.briefs", { limit: 1_000_000 }, ctx(0));
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect((out.value as { briefs: unknown[] }).briefs).toHaveLength(MAX_BRIEFS_LIMIT);
  });
});

describe("fleet.briefs card filters", () => {
  let db: Database;
  let store: FleetStore;

  beforeEach(() => {
    db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    db.exec(FLEET_V60_SQL);
    for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
    store = new FleetStore(db);
  });

  let tick = 1000;
  function seed(jobId: string, subjectKey: string, agentMethod: string, md: string | null): void {
    const runId = store.openRun({
      startedAt: 1000,
      hostPower: "ac",
      hostIdleMs: 0,
      hostSource: "measured",
      remoteCallBudget: 0,
    });
    tick += 1;
    store.recordBrief({
      runId,
      jobId,
      subjectKey,
      agentMethod,
      briefMarkdown: md,
      findingsJson: "{}",
      synthesisJson: null,
      createdAt: tick,
      expiresAt: tick + 86_400_000,
    });
  }

  function cx(): FleetRpcCtx {
    return {
      scheduler: undefined,
      store,
      hostActivity: { probe: async () => ({ power: "ac", idleMs: 0, source: "measured" }) },
      config: DEFAULT_FLEET_CONFIG,
      jobs: [],
      now: () => 2000,
    };
  }

  test("agentMethod, nonSweep and withMarkdown reach the store", async () => {
    seed("n", "n", "agents.decisions", "x");
    seed("sw", "services:a", "agents.decisions", "x");
    seed("e", "e", "agents.decisions", null);
    seed("g", "g", "agents.glossary", "x");
    const r = await dispatchFleetRpc(
      "fleet.briefs",
      { agentMethod: "agents.decisions", nonSweep: true, withMarkdown: true, limit: 1 },
      cx(),
    );
    const briefs = (r as { value: { briefs: Array<{ jobId: string }> } }).value.briefs;
    expect(briefs.map((b) => b.jobId)).toEqual(["n"]);
  });

  test("a non-boolean nonSweep / withMarkdown is -32602", async () => {
    await expect(dispatchFleetRpc("fleet.briefs", { nonSweep: "yes" }, cx())).rejects.toThrow(
      "fleet: nonSweep must be a boolean",
    );
    await expect(dispatchFleetRpc("fleet.briefs", { withMarkdown: 1 }, cx())).rejects.toThrow(
      "fleet: withMarkdown must be a boolean",
    );
  });

  test("an empty agentMethod is -32602", async () => {
    await expect(dispatchFleetRpc("fleet.briefs", { agentMethod: "" }, cx())).rejects.toThrow(
      /agentMethod must be a non-empty string/,
    );
  });
});
