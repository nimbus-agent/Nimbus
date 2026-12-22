import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FleetRunBudget } from "../fleet/fleet-scheduler.ts";
import { FLEET_CAPABILITY } from "../fleet/fleet-scheduler.ts";
import { FleetStore } from "../fleet/fleet-store.ts";
import { AI_V2_CAPABILITIES } from "../policy/types.ts";
import { assembleFleetRuntime } from "./assemble.ts";
import { processEnvDelete, processEnvSet } from "./env-access.ts";
import {
  DAY_MS,
  enforcedWith,
  setupAssembleFleetRuntime,
  stubGate,
} from "./testing/assemble-fleet.test-helpers.ts";

describe("FLEET_CAPABILITY", () => {
  test("is a real AI_V2_CAPABILITIES member, not a string only this file believes in", () => {
    // A typo here would read as "never disabled" — the direction that fails OPEN, which is why the
    // constant is pinned against the frozen list rather than repeated at the enforcement site.
    expect([...AI_V2_CAPABILITIES]).toContain(FLEET_CAPABILITY);
  });
});

describe("assembleFleetRuntime", () => {
  const suite = setupAssembleFleetRuntime();
  const { deps, writeToml } = suite;

  test("no [fleet] block at all constructs nothing", () => {
    const { gate } = stubGate(enforcedWith({}));
    expect(assembleFleetRuntime(deps(gate)).scheduler).toBeUndefined();
  });

  test("enabled with a job starts a scheduler and registers its stop in sidecarStops", () => {
    writeToml(
      `[fleet]\nenabled = true\n\n[[fleet.job]]\nname = "nightly"\nagent = "catchup"\ninterval_seconds = 3600\n`,
    );
    const { gate } = stubGate(enforcedWith({}));
    const before = suite.stops.length;
    const scheduler = assembleFleetRuntime(deps(gate)).scheduler;
    expect(scheduler).toBeDefined();
    expect(suite.stops).toHaveLength(before + 1);
  });

  /**
   * I38's audit trail. `FleetSchedulerDeps`' budget dep is optional, and this call site simply did
   * not pass it — so `fleet_run.remote_calls_made` recorded `0` on every production run while the
   * column purported to count remote model calls, and `remote_call_budget` recorded a per-run cap
   * the run did not have. A persisted field that is always wrong is a false record, not a missing
   * feature, which is why this is asserted at the BOOT site rather than left to the scheduler's own
   * tests: the scheduler was already correct, and nothing reached it.
   *
   * White-box (`deps` is `private` to TypeScript only) because there is no black-box way to see an
   * optional dependency that was never supplied — a run row reading `0` is exactly what the bug
   * produced, so observing the row cannot distinguish "no calls" from "not wired".
   */
  test("the scheduler is given the live remote budget the invoker caps against", () => {
    writeToml(
      `[fleet]
enabled = true
allow_remote = true
remote_call_budget = 3

[[fleet.job]]
name = "nightly"
agent = "catchup"
interval_seconds = 3600
`,
    );
    const { gate } = stubGate(enforcedWith({}));
    const scheduler = assembleFleetRuntime(deps(gate)).scheduler;
    expect(scheduler).toBeDefined();
    const wired = (scheduler as unknown as { deps: { remoteBudget?: FleetRunBudget } }).deps
      .remoteBudget;
    expect(wired).toBeDefined();
    // A REAL budget carrying the configured cap, not a stub: `remaining()` is the effective cap and
    // `reset()` is the method that makes `remote_call_budget` a per-RUN key. Asserting the cap is
    // what distinguishes the wired budget from any object that merely has the right method names.
    expect(wired?.remaining()).toBe(3);
    expect(wired?.spent()).toBe(0);
    expect(typeof wired?.reset).toBe("function");
  });

  /**
   * The failure mode the fix could reintroduce: two budgets. The scheduler would then reset and
   * report an instance nothing ever spends against, and both columns would go back to being wrong —
   * the same false record wearing a getter. Exactly one construction in this module is what makes
   * the scheduler's run boundary and the invoker's cap the same object.
   */
  test("exactly ONE FleetRemoteBudget is constructed in assemble.ts — the run boundary and the cap are one object", async () => {
    const src = await readFile(join(import.meta.dir, "assemble/fleet-boot.ts"), "utf8");
    const calls = src.match(/createFleetRemoteBudget\s*\(/g) ?? [];
    expect(calls).toHaveLength(1);
  });

  test("enabled but with NO job constructs nothing — an empty fleet is not a running one", () => {
    writeToml(`[fleet]\nenabled = true\n`);
    const { gate } = stubGate(enforcedWith({}));
    expect(assembleFleetRuntime(deps(gate)).scheduler).toBeUndefined();
  });

  test("one bad user job no longer disables the fleet", () => {
    writeToml(
      `[fleet]
enabled = true

[[fleet.job]]
name = "nightly"
agent = "catchup"
interval_seconds = 3600

[[fleet.job]]
name = "bad"
agent = "preflight"
interval_seconds = 3600
`,
    );
    const { gate } = stubGate(enforcedWith({}));
    const runtime = assembleFleetRuntime(deps(gate));
    expect(runtime.scheduler).toBeDefined();
    expect(runtime.jobs.map((j) => j.name)).toEqual(["nightly"]);
    expect(runtime.dropped.map((d) => [d.name, d.reason])).toEqual([
      ["bad", `[[fleet.job]] bad agent "preflight" is not fleet-eligible`],
    ]);
    expect(runtime.origins.get("nightly")?.layer.kind).toBe("base");
  });

  test("a stub that silences the only job builds no scheduler", () => {
    writeToml(`[fleet]
enabled = true

[[fleet.job]]
name = "nightly"
enabled = false
`);
    const { gate } = stubGate(enforcedWith({}));
    const runtime = assembleFleetRuntime(deps(gate));
    expect(runtime.scheduler).toBeUndefined();
    expect(runtime.jobs).toEqual([]);
    expect(runtime.disabled.map((d) => d.name)).toEqual(["nightly"]);
    expect(runtime.dropped).toEqual([]);
  });

  /**
   * The parser THROWS on `allow_remote` without a budget, by design. This is the caller that has
   * to survive it: the fleet is optional and default-off, the index is not, and taking gateway
   * boot down over a malformed optional block would be wildly disproportionate.
   */
  test("a malformed [fleet] block disables the fleet WITHOUT throwing", () => {
    writeToml(`[fleet]\nenabled = true\nallow_remote = true\nremote_call_budget = 0\n`);
    const { gate } = stubGate(enforcedWith({}));
    let scheduler: unknown = "unset";
    expect(() => {
      scheduler = assembleFleetRuntime(deps(gate)).scheduler;
    }).not.toThrow();
    expect(scheduler).toBeUndefined();
  });

  /**
   * Retention must not hinge on whether today's config parses. Old rows exist either way, and a
   * machine that keeps every fleet brief forever because of one bad TOML line is a data-retention
   * failure caused by a typo.
   */
  test("a malformed [fleet] block still prunes, using the DEFAULT window", () => {
    writeToml(`[fleet]\nenabled = true\nallow_remote = true\nremote_call_budget = 0\n`);
    const store = new FleetStore(suite.db);
    // DEFAULT_FLEET_CONFIG.retentionDays is 14: 20 days old goes, 3 days old stays.
    for (const ageDays of [20, 3]) {
      store.openRun({
        startedAt: Date.now() - ageDays * DAY_MS,
        hostPower: "unknown",
        hostIdleMs: null,
        hostSource: "power_only",
        remoteCallBudget: 0,
      });
    }
    const { gate } = stubGate(enforcedWith({}));
    expect(assembleFleetRuntime(deps(gate)).scheduler).toBeUndefined();
    expect((suite.db.query("SELECT COUNT(*) AS c FROM fleet_run").get() as { c: number }).c).toBe(
      1,
    );
  });

  test("the PROFILE toml is what is read, not a hardcoded nimbus.toml", () => {
    // The base file says disabled; the active profile's file enables it. A profile-blind loader
    // would return `undefined` here — the exact bug `loadNimbusAgentsFromPath` was born from.
    writeToml(`[fleet]\nenabled = false\n`);
    writeToml(
      `[fleet]\nenabled = true\n\n[[fleet.job]]\nname = "n"\nagent = "catchup"\ninterval_seconds = 60\n`,
      "nimbus.work.toml",
    );
    processEnvSet("NIMBUS_PROFILE", "work");
    try {
      const { gate } = stubGate(enforcedWith({}));
      expect(assembleFleetRuntime(deps(gate)).scheduler).toBeDefined();
    } finally {
      processEnvDelete("NIMBUS_PROFILE");
    }
  });

  /**
   * `capabilityDisabled` is read on EVERY tick, so it must reflect a policy installed AFTER boot.
   * A boolean snapshotted at construction would leave a fleet running all night under a lockoff
   * the org had already distributed.
   */
  test("the agent_fleet lockoff is read LIVE, not snapshotted at boot", () => {
    writeToml(
      `[fleet]\nenabled = true\n\n[[fleet.job]]\nname = "n"\nagent = "catchup"\ninterval_seconds = 60\n`,
    );
    const { gate, set } = stubGate(enforcedWith({}));
    const scheduler = assembleFleetRuntime(deps(gate)).scheduler;
    const held = (scheduler as unknown as { deps: { capabilityDisabled: boolean } }).deps;
    expect(held.capabilityDisabled).toBe(false);

    set(enforcedWith({ capabilitiesDisabled: new Set([FLEET_CAPABILITY]) }));
    expect(held.capabilityDisabled).toBe(true);
  });

  test("a DIFFERENT disabled capability does not disable the fleet", () => {
    writeToml(
      `[fleet]\nenabled = true\n\n[[fleet.job]]\nname = "n"\nagent = "catchup"\ninterval_seconds = 60\n`,
    );
    const { gate } = stubGate(
      enforcedWith({ capabilitiesDisabled: new Set(["code_execution", "computer_use"]) }),
    );
    const scheduler = assembleFleetRuntime(deps(gate)).scheduler;
    const held = (scheduler as unknown as { deps: { capabilityDisabled: boolean } }).deps;
    expect(held.capabilityDisabled).toBe(false);
  });
});
