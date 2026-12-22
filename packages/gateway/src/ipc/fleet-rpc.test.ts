import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml, NimbusFleetToml } from "../config/fleet-toml.ts";
import { DEFAULT_FLEET_CONFIG } from "../config/fleet-toml.ts";
import {
  FleetDisabledError,
  FleetJobNotFoundError,
  FleetReloadingError,
  type FleetRunSummary,
} from "../fleet/fleet-scheduler.ts";
import { FleetStore } from "../fleet/fleet-store.ts";
import { FLEET_SUBJECTS_V63_SQL } from "../index/fleet-subjects-v63-sql.ts";
import { FLEET_V60_SQL } from "../index/fleet-v60-sql.ts";
import { dispatchFleetRpc, type FleetRpcCtx, FleetRpcError } from "./fleet-rpc.ts";

// A minimal stand-in for `FleetScheduler` — only `runOnce` is ever called through this surface.
interface FakeScheduler {
  runOnce(opts?: { force?: boolean; jobName?: string }): Promise<FleetRunSummary>;
}

const COMPLETED: FleetRunSummary = {
  runId: "run-1",
  outcome: "completed",
  jobsAttempted: 1,
  jobsCompleted: 1,
  jobsUnattempted: 0,
  jobsSkippedNotDue: 0,
  subjectsInScope: 1,
  subjectsAttempted: 1,
  subjectsCompleted: 1,
};

test("fleet.status reports the live probe and config without running anything", async () => {
  const out = await dispatchFleetRpc("fleet.status", {}, {
    scheduler: undefined,
    store: undefined,
    hostActivity: { probe: async () => ({ power: "ac", idleMs: 1000, source: "measured" }) },
    config: { enabled: false },
  } as never);
  expect(out).toMatchObject({ kind: "hit" });
  if (out.kind !== "hit") throw new Error("expected a hit");
  expect(out.value).toMatchObject({ enabled: false, running: false });
});

test("fleet.status reports running: true and the real config/jobsConfigured when a scheduler IS wired", async () => {
  // Red-prove: hardcoding `running: false` in `handleStatus` passed the WHOLE suite before this
  // test existed — the only prior assertion on `running` was the `false` case above, and neither
  // `jobsConfigured` nor a config field was pinned against a ctx that actually carried them (the
  // `as never` ctx used everywhere else supplies at most one field, and the CLI's own status test
  // stubs the rendered response rather than exercising this handler). This ctx carries a REAL
  // scheduler, a REAL jobs array and a REAL (non-default) config, so a hardcoded `false`/`0`/a
  // dropped config field all fail here.
  const scheduler: FakeScheduler = { runOnce: async () => COMPLETED };
  const jobs: readonly NimbusFleetJobToml[] = [
    {
      name: "a",
      agent: "catchup",
      intervalSeconds: 60,
      params: {},
      digestMinDelta: 1,
      sweep: null,
    },
    {
      name: "b",
      agent: "ownership",
      intervalSeconds: 120,
      params: {},
      digestMinDelta: 1,
      sweep: null,
    },
  ];
  const config: NimbusFleetToml = {
    ...DEFAULT_FLEET_CONFIG,
    enabled: true,
    allowRemote: true,
    remoteCallBudget: 7,
    minIdleSeconds: 42,
    requireAcPower: false,
    retentionDays: 3,
  };
  const out = await dispatchFleetRpc("fleet.status", {}, {
    scheduler,
    store: undefined,
    hostActivity: { probe: async () => ({ power: "battery", idleMs: 500, source: "measured" }) },
    config,
    jobs,
    now: () => 0,
  } as never);
  if (out.kind !== "hit") throw new Error("expected a hit");
  expect(out.value).toEqual({
    enabled: true,
    running: true,
    allowRemote: true,
    remoteCallBudget: 7,
    minIdleSeconds: 42,
    requireAcPower: false,
    retentionDays: 3,
    jobsConfigured: 2,
    jobsDisabled: 0,
    droppedJobs: [],
    probe: { power: "battery", idleMs: 500, source: "measured" },
  });
});

test("an unknown fleet method is a miss, not a throw", async () => {
  const out = await dispatchFleetRpc("fleet.nope", {}, {} as never);
  expect(out).toMatchObject({ kind: "miss" });
});

describe("fleet.runNow threads jobName through to the scheduler", () => {
  test('a { job: "b" } param reaches runOnce with jobName: "b"', async () => {
    let received: { force?: boolean; jobName?: string } | undefined;
    const scheduler: FakeScheduler = {
      runOnce: async (opts) => {
        received = opts;
        return COMPLETED;
      },
    };
    const out = await dispatchFleetRpc("fleet.runNow", { job: "b" }, {
      scheduler,
      config: DEFAULT_FLEET_CONFIG,
      hostActivity: undefined,
      now: () => 0,
    } as never);
    expect(out).toMatchObject({ kind: "hit" });
    expect(received).toEqual({ jobName: "b", force: false });
  });

  test("no job name means run every configured job (jobName undefined)", async () => {
    let received: { force?: boolean; jobName?: string } | undefined;
    const scheduler: FakeScheduler = {
      runOnce: async (opts) => {
        received = opts;
        return COMPLETED;
      },
    };
    await dispatchFleetRpc("fleet.runNow", {}, {
      scheduler,
      config: DEFAULT_FLEET_CONFIG,
      hostActivity: undefined,
      now: () => 0,
    } as never);
    expect(received?.jobName).toBeUndefined();
    expect(received?.force).toBe(false);
  });

  test("force: true reaches runOnce", async () => {
    let received: { force?: boolean; jobName?: string } | undefined;
    const scheduler: FakeScheduler = {
      runOnce: async (opts) => {
        received = opts;
        return COMPLETED;
      },
    };
    await dispatchFleetRpc("fleet.runNow", { job: "a", force: true }, {
      scheduler,
      config: DEFAULT_FLEET_CONFIG,
      hostActivity: undefined,
      now: () => 0,
    } as never);
    expect(received).toEqual({ jobName: "a", force: true });
  });

  test("no scheduler wired throws a FleetRpcError rather than a generic miss", async () => {
    await expect(
      dispatchFleetRpc("fleet.runNow", {}, {
        scheduler: undefined,
        config: DEFAULT_FLEET_CONFIG,
        hostActivity: undefined,
        now: () => 0,
      } as never),
    ).rejects.toThrow(FleetRpcError);
  });

  test("FleetDisabledError from the scheduler surfaces as a FleetRpcError", async () => {
    const scheduler: FakeScheduler = {
      runOnce: async () => {
        throw new FleetDisabledError("fleet is disabled ([fleet] enabled = false)");
      },
    };
    await expect(
      dispatchFleetRpc("fleet.runNow", {}, {
        scheduler,
        config: DEFAULT_FLEET_CONFIG,
        hostActivity: undefined,
        now: () => 0,
      } as never),
    ).rejects.toThrow(FleetRpcError);
  });

  test("FleetJobNotFoundError surfaces as a -32602 FleetRpcError, not a silent run-everything", async () => {
    const scheduler: FakeScheduler = {
      runOnce: async () => {
        throw new FleetJobNotFoundError("no such fleet job: typo_job");
      },
    };
    try {
      await dispatchFleetRpc("fleet.runNow", { job: "typo_job" }, {
        scheduler,
        config: DEFAULT_FLEET_CONFIG,
        hostActivity: undefined,
        now: () => 0,
      } as never);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FleetRpcError);
      expect((e as FleetRpcError).rpcCode).toBe(-32602);
    }
  });
});

describe("handlers read the ctx at call time", () => {
  const mkJob = (name: string): NimbusFleetJobToml => ({
    name,
    agent: "catchup",
    intervalSeconds: 3600,
    params: {},
    digestMinDelta: 1,
    sweep: null,
  });

  function liveCtx(live: { config: NimbusFleetToml; jobs: readonly NimbusFleetJobToml[] }) {
    const db = new Database(":memory:");
    db.run("PRAGMA foreign_keys = ON");
    db.exec(FLEET_V60_SQL);
    for (const stmt of FLEET_SUBJECTS_V63_SQL) db.exec(stmt);
    return {
      scheduler: undefined,
      store: new FleetStore(db),
      hostActivity: { probe: async () => ({ power: "ac", idleMs: 0, source: "measured" }) },
      get config() {
        return live.config;
      },
      get jobs() {
        return live.jobs;
      },
      now: () => 1_000_000,
    } as unknown as FleetRpcCtx;
  }

  test("fleet.list, fleet.status and fleet.digest see a swapped config and job list", async () => {
    const live = {
      config: { ...DEFAULT_FLEET_CONFIG, enabled: false } as NimbusFleetToml,
      jobs: [mkJob("old_job")] as readonly NimbusFleetJobToml[],
    };
    const c = liveCtx(live);
    const names = async () => {
      const out = await dispatchFleetRpc("fleet.list", {}, c);
      if (out.kind !== "hit") throw new Error("expected a hit");
      return (out.value as { jobs: { name: string }[] }).jobs.map((j) => j.name);
    };
    const status = async () => {
      const out = await dispatchFleetRpc("fleet.status", {}, c);
      if (out.kind !== "hit") throw new Error("expected a hit");
      return out.value as { enabled: boolean; jobsConfigured: number };
    };
    const digest = async () => {
      const out = await dispatchFleetRpc("fleet.digest", {}, c);
      if (out.kind !== "hit") throw new Error("expected a hit");
      return (out.value as { markdown: string }).markdown;
    };
    expect(await names()).toEqual(["old_job"]);
    expect(await status()).toMatchObject({ enabled: false, jobsConfigured: 1 });
    expect(await digest()).toContain("old_job");

    live.config = { ...DEFAULT_FLEET_CONFIG, enabled: true };
    live.jobs = [mkJob("new_a"), mkJob("new_b")];
    expect(await names()).toEqual(["new_a", "new_b"]);
    expect(await status()).toMatchObject({ enabled: true, jobsConfigured: 2 });
    const md = await digest();
    expect(md).toContain("new_a");
    expect(md).not.toContain("old_job");
  });

  test("runNow waits for a pending reload and runs on the scheduler that replaced the old one", async () => {
    let release: () => void = () => undefined;
    const pending = new Promise<void>((r) => {
      release = r;
    });
    const calls: string[] = [];
    const a: FakeScheduler = {
      runOnce: async () => {
        calls.push("A");
        return COMPLETED;
      },
    };
    const b: FakeScheduler = {
      runOnce: async () => {
        calls.push("B");
        return COMPLETED;
      },
    };
    let current: FakeScheduler = a;
    const c = {
      get scheduler() {
        return current;
      },
      settled: () => pending,
      config: DEFAULT_FLEET_CONFIG,
      hostActivity: undefined,
      now: () => 0,
    } as unknown as FleetRpcCtx;
    const run = dispatchFleetRpc("fleet.runNow", {}, c);
    await Promise.resolve();
    expect(calls).toEqual([]);
    current = b;
    release();
    await run;
    expect(calls).toEqual(["B"]);
  });

  test("runNow refuses with the retryable reloading error when a reload outlasts the wait", async () => {
    const calls: string[] = [];
    const scheduler: FakeScheduler = {
      runOnce: async () => {
        calls.push("ran");
        return COMPLETED;
      },
    };
    const c = {
      scheduler,
      settled: () => new Promise<void>(() => undefined),
      reloadWaitMs: 10,
      config: DEFAULT_FLEET_CONFIG,
      hostActivity: undefined,
      now: () => 0,
    } as unknown as FleetRpcCtx;
    try {
      await dispatchFleetRpc("fleet.runNow", {}, c);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FleetRpcError);
      expect((e as FleetRpcError).rpcCode).toBe(-32000);
      expect((e as FleetRpcError).message).toBe("fleet is reloading its config; try again");
    }
    expect(calls).toEqual([]);
  });

  test("runNow on a retired scheduler is a clear -32000 error", async () => {
    const scheduler: FakeScheduler = {
      runOnce: async () => {
        throw new FleetReloadingError();
      },
    };
    try {
      await dispatchFleetRpc("fleet.runNow", {}, {
        scheduler,
        config: DEFAULT_FLEET_CONFIG,
        hostActivity: undefined,
        now: () => 0,
      } as never);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FleetRpcError);
      expect((e as FleetRpcError).rpcCode).toBe(-32000);
      expect((e as FleetRpcError).message).toBe("fleet is reloading its config; try again");
    }
  });
});
