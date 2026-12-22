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
import { dispatchFleetRpc, type FleetRpcCtx, FleetRpcError } from "./fleet-rpc.ts";

describe("fleet.digest", () => {
  const NOW = 1_000_000;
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

  test("returns a digest over the requested window", async () => {
    const out = await dispatchFleetRpc("fleet.digest", { windowMs: 86_400_000 }, ctx(NOW));
    expect(out).toMatchObject({ kind: "hit" });
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect(out.value).toMatchObject({ windowMs: 86_400_000, generatedAt: NOW });
    expect(typeof (out.value as { markdown: string }).markdown).toBe("string");
  });

  test("defaults the window to 24h when omitted", async () => {
    const out = await dispatchFleetRpc("fleet.digest", {}, ctx(NOW));
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect((out.value as { windowMs: number }).windowMs).toBe(86_400_000);
  });

  test.each([-1, 0, 1.5, "24h"])("rejects windowMs = %p", async (windowMs) => {
    await expect(dispatchFleetRpc("fleet.digest", { windowMs }, ctx(NOW))).rejects.toThrow(
      FleetRpcError,
    );
  });

  test("fails cleanly when the store is absent", async () => {
    await expect(
      dispatchFleetRpc("fleet.digest", {}, ctx(NOW, { store: undefined })),
    ).rejects.toThrow(FleetRpcError);
  });
});

describe("fleet layers, disabled and dropped jobs", () => {
  const base = { kind: "base", id: "base", path: "/cfg/nimbus.toml" } as const;
  const pack = { kind: "pack", id: "oncall", path: "/cfg/packs/oncall.toml" } as const;
  const job: NimbusFleetJobToml = {
    name: "morning",
    agent: "catchup",
    intervalSeconds: 60,
    params: {},
    digestMinDelta: 1,
    sweep: null,
  };
  const hostActivity = { probe: async () => ({ power: "ac", idleMs: 0, source: "measured" }) };

  test("status reports disabled and dropped", async () => {
    const out = await dispatchFleetRpc("fleet.status", {}, {
      hostActivity,
      config: DEFAULT_FLEET_CONFIG,
      jobs: [job],
      disabled: [{ name: "old", agent: null, origin: { layer: base, replaces: [] } }],
      dropped: [{ name: "bad", layer: pack, reason: "agent required" }],
      now: () => 0,
    } as never);
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect(out.value).toMatchObject({
      jobsConfigured: 1,
      jobsDisabled: 1,
      droppedJobs: [{ name: "bad", layer: pack, reason: "agent required" }],
    });
  });

  test("list carries each job's layer and the disabled jobs with what they disable", async () => {
    const out = await dispatchFleetRpc("fleet.list", {}, {
      hostActivity,
      config: DEFAULT_FLEET_CONFIG,
      jobs: [job],
      origins: new Map([["morning", { layer: base, replaces: [pack] }]]),
      disabled: [{ name: "noisy", agent: "janitor", origin: { layer: base, replaces: [pack] } }],
      now: () => 0,
    } as never);
    if (out.kind !== "hit") throw new Error("expected a hit");
    const v = out.value as { jobs: Array<{ layer: unknown }>; disabled: unknown };
    expect(v.jobs[0]?.layer).toEqual(base);
    expect(v.disabled).toEqual([
      { name: "noisy", agent: "janitor", layer: base, disables: [pack] },
    ]);
  });

  test("an orphan stub lists disables: []", async () => {
    const out = await dispatchFleetRpc("fleet.list", {}, {
      hostActivity,
      config: DEFAULT_FLEET_CONFIG,
      jobs: [],
      disabled: [{ name: "ghost", agent: null, origin: { layer: base, replaces: [] } }],
      now: () => 0,
    } as never);
    if (out.kind !== "hit") throw new Error("expected a hit");
    expect((out.value as { disabled: unknown }).disabled).toEqual([
      { name: "ghost", agent: null, layer: base, disables: [] },
    ]);
  });

  test("runNow on a disabled job names it", async () => {
    try {
      await dispatchFleetRpc("fleet.runNow", { job: "noisy" }, {
        hostActivity,
        config: DEFAULT_FLEET_CONFIG,
        disabled: [{ name: "noisy", agent: null, origin: { layer: base, replaces: [] } }],
        now: () => 0,
      } as never);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FleetRpcError);
      expect((e as FleetRpcError).rpcCode).toBe(-32602);
      expect((e as FleetRpcError).message).toBe(
        'fleet: job "noisy" is disabled by enabled = false in /cfg/nimbus.toml',
      );
    }
  });

  test("runNow on a dropped job names the layer and reason, even with no scheduler", async () => {
    try {
      await dispatchFleetRpc("fleet.runNow", { job: "bad" }, {
        hostActivity,
        config: DEFAULT_FLEET_CONFIG,
        dropped: [{ name: "bad", layer: pack, reason: "agent required" }],
        now: () => 0,
      } as never);
      throw new Error("expected a throw");
    } catch (e) {
      expect(e).toBeInstanceOf(FleetRpcError);
      expect((e as FleetRpcError).rpcCode).toBe(-32602);
      expect((e as FleetRpcError).message).toBe(
        'fleet: job "bad" was dropped (pack:oncall): agent required',
      );
    }
  });

  test("runNow runs a scheduled job whose later same-named duplicate was dropped", async () => {
    // `resolveFleetJobs` keeps the FIRST copy of a same-layer duplicate and drops the later one,
    // so one name can be both scheduled and in `dropped`. The scheduled copy must still run.
    const calls: unknown[] = [];
    const scheduler = {
      runOnce: async (opts: unknown) => {
        calls.push(opts);
        return { jobsAttempted: 1 };
      },
    };
    const job = { name: "d", agent: "catchup", intervalSeconds: 60 };
    await dispatchFleetRpc("fleet.runNow", { job: "d" }, {
      hostActivity,
      config: DEFAULT_FLEET_CONFIG,
      scheduler,
      jobs: [job],
      dropped: [{ name: "d", layer: base, reason: "[[fleet.job]] duplicate name: d" }],
      now: () => 0,
    } as never);
    expect(calls).toEqual([{ jobName: "d", force: false }]);
  });
});
