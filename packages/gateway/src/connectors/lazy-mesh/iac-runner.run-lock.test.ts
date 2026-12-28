import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMockVault } from "../../vault/mock.ts";
import { createConnectorDispatcher } from "../registry.ts";
import { type IacRunnerDeps, routeIacTools } from "./iac-runner.ts";
import { type FakeChild, setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

const { root, work, iacRoot, GRANTS, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

describe("the run lock lives until the child is dead (review finding)", () => {
  test("a second run on the same directory is refused while the first holds it", async () => {
    const { r } = runner("answer");
    const first = await openRun(r);
    const second = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    expect(second).toEqual({
      ok: false,
      reason: "iac: another run is using this working directory",
    });
    first.release();
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  /** The child finishes by itself, and what waits for its exit has run. */
  async function finish(child: FakeChild | undefined): Promise<void> {
    child?.exit(0);
    await new Promise((res) => setTimeout(res, 20));
  }

  test("an overrunning plan is reported at its budget, and the lock stays until the child has exited", async () => {
    const { r, children } = runner("hang-ignore-term", {
      timeoutsMs: { iac_terraform_plan: 30 },
      escalateAfterMs: 60_000,
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("time limit");
    // The gate's finally runs now (the dispatcher raced the same budget): release is called.
    run.release();
    expect(children[0]?.inputClosed).toBe(true);
    // Still locked: the child is alive.
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(false);
    await finish(children[0]);
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("an overrunning apply says the infrastructure may be partly changed, and has a minute to finish", async () => {
    const { r, children } = runner("hang-ignore-term", { timeoutsMs: { iac_terraform_apply: 30 } });
    const run = await openRun(r);
    const approved = join(iacRoot, "approved", "c".repeat(32), "d".repeat(32));
    mkdirSync(approved, { recursive: true });
    const planFile = join(approved, "plan.tfplan");
    writeFileSync(planFile, "x");
    await expect(
      r.execute("iac_terraform_apply", {
        workingDirectory: work,
        planFile,
        planSha256: "0".repeat(64),
      }),
    ).rejects.toThrow("may be partly changed");
    run.release();
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(false);
    await finish(children[0]);
    // It was never signalled: SIGTERM ends the sandbox, and the apply in it, at once.
    expect(children[0]?.kills).toEqual([]);
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("a child still there when its grace is over is ended, and the run is freed", async () => {
    const { r, children } = runner("hang", {
      timeoutsMs: { iac_terraform_plan: 30 },
      escalateAfterMs: 20,
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("time limit");
    run.release();
    for (let i = 0; i < 200 && children[0]?.exited === false; i += 1) await Bun.sleep(10);
    expect(children[0]?.kills).toEqual([false]);
    await finish(children[0]);
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("the run's staging and approved directories are removed when the run is freed, not before", async () => {
    const removed: string[] = [];
    const { r, children } = runner("hang-ignore-term", {
      timeoutsMs: { iac_terraform_plan: 20 },
      escalateAfterMs: 60_000,
      removeTree: (p) => {
        removed.push(p);
      },
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow();
    run.release();
    const runDirs = (): string[] =>
      removed.filter((p) => p.includes("staging") && p !== join(iacRoot, "staging"));
    expect(runDirs()).toEqual([]);
    await finish(children[0]);
    expect(runDirs()).toHaveLength(1);
  });

  test("a child that exits before it answers rejects the call and still frees the run", async () => {
    const { r } = runner("exit-early");
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("before it answered");
    run.release();
    await new Promise((res) => setTimeout(res, 20));
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("a spawn that throws frees the live count (no wedged lock)", async () => {
    const { r } = runner("answer", {
      spawnChild: () => {
        throw new Error("no sandbox");
      },
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("no sandbox");
    run.release();
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });
});

describe("the run lock covers nested workdirs (review item 5)", () => {
  const nested = join(work, "nested");
  const sibling = join(root, "work-sibling");
  mkdirSync(nested, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const both = { grants: () => ({ ...GRANTS, workdirs: [work, sibling] }) };

  test("a run inside a live run's directory, and one containing it, are refused", async () => {
    const { r } = runner("answer", both);
    const outer = await openRun(r);
    const inner = await r.preflight("iac_terraform_apply", { workingDirectory: nested });
    expect(inner).toEqual({
      ok: false,
      reason: "iac: another run is using this working directory",
    });
    outer.release();
    const innerRun = await r.preflight("iac_terraform_apply", { workingDirectory: nested });
    expect(innerRun.ok).toBe(true);
    const outerAgain = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    expect(outerAgain.ok).toBe(false);
    if (innerRun.ok) innerRun.release();
  });

  test("a directory that merely shares a name prefix is not nested", async () => {
    const { r } = runner("answer", both);
    const outer = await openRun(r);
    const other = await r.preflight("iac_terraform_apply", { workingDirectory: sibling });
    expect(other.ok).toBe(true);
    outer.release();
    if (other.ok) other.release();
  });
});

describe("the live count is taken before the first await (review item 6)", () => {
  test("a gate that finishes while the credential is loading does not free the run", async () => {
    const removed: string[] = [];
    const { r, children } = runner(
      "answer",
      {
        grants: () => ({ ...GRANTS, clouds: ["azure"] }),
        removeTree: (p) => {
          removed.push(p);
        },
      },
      { content: [] },
    );
    const run = await openRun(r);
    removed.length = 0;
    const call = r.execute("iac_terraform_plan", PLAN_INPUT);
    run.release(); // the gate is done while cloudEnv is still awaiting
    const stillLocked = r.preflight("iac_terraform_apply", { workingDirectory: work });
    expect((await stillLocked).ok).toBe(false);
    expect(removed.filter((p) => p.includes("staging"))).toEqual([]);
    await call;
    expect(children).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 30));
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("a failure while the credential loads frees the count again", async () => {
    const vault = createMockVault();
    const failing = { ...vault, get: async () => Promise.reject(new Error("vault locked")) };
    const { r, children } = runner("answer", {
      vault: failing as unknown as IacRunnerDeps["vault"],
      grants: () => ({ ...GRANTS, clouds: ["azure"] }),
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow();
    run.release();
    expect(children).toEqual([]);
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });
});

describe("the dispatcher's race stays above the runner's budget (D2 whole-branch review 3)", () => {
  test("a hung apply reaches the caller with the runner's own text, not the dispatcher's generic one", async () => {
    const timing = {
      budgetsMs: { iac_terraform_apply: 40 },
      escalateAfterMs: 20,
      exitWaitMs: 20,
      // For the work before the runner's own timer starts, as in production (30 s there). Only a
      // runner that never answers waits it out, so it costs no time here.
      marginMs: 5_000,
    };
    const { r } = runner("hang-ignore-term", {
      timeoutsMs: timing.budgetsMs,
      escalateAfterMs: timing.escalateAfterMs,
      exitWaitMs: timing.exitWaitMs,
    });
    const run = await openRun(r);
    const approved = join(iacRoot, "approved", "e".repeat(32), "f".repeat(32));
    mkdirSync(approved, { recursive: true });
    const planFile = join(approved, "plan.tfplan");
    writeFileSync(planFile, "x");
    const merged: Record<string, { execute?: (i: unknown) => Promise<unknown> }> = {
      iac_iac_terraform_apply: { execute: async () => "original" },
    };
    routeIacTools(merged, r);
    const dispatcher = createConnectorDispatcher(
      { listTools: async () => merged as never },
      { iacTiming: timing },
    );
    await expect(
      dispatcher.dispatch({
        type: "iac.terraform.apply",
        payload: {
          mcpToolId: "iac_iac_terraform_apply",
          input: { workingDirectory: work, planFile, planSha256: "0".repeat(64) },
        },
      }),
    ).rejects.toThrow("may be partly changed; check the Terraform state");
    run.release();
    await new Promise((res) => setTimeout(res, 100));
  }, 10_000);
});
