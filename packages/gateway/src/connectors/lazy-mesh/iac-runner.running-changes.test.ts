// The approved changes the runner is carrying out: a plain `nimbus stop` is refused while one runs.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IacRunner } from "./iac-runner.ts";
import { type FakeChild, setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

const { work, iacRoot, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

const approved = join(iacRoot, "approved", "a".repeat(32), "b".repeat(32));
const APPLY_INPUT = { workingDirectory: work, planFile: join(approved, "plan.tfplan") };

/** An apply inside an open run, with its plan file in place. */
async function startApply(
  r: IacRunner,
): Promise<{ call: Promise<unknown>; release: () => void; startedAt: number }> {
  const run = await openRun(r);
  mkdirSync(approved, { recursive: true });
  writeFileSync(APPLY_INPUT.planFile, "x");
  const startedAt = Date.now();
  const call = r.execute("iac_terraform_apply", APPLY_INPUT);
  call.catch(() => undefined);
  return { call, release: run.release, startedAt };
}

const settle = (ms = 30): Promise<void> => new Promise((res) => setTimeout(res, ms));

describe("the approved changes that are running", () => {
  test("a change counts from the call until its process has exited", async () => {
    const { r, children } = runner("answer-linger");
    const { call, release, startedAt } = await startApply(r);
    // Before there is a process: the credential and the folders come first.
    expect(children).toHaveLength(0);
    const [change, ...others] = r.runningChanges();
    expect(others).toEqual([]);
    expect(change?.what).toBe("Terraform apply");
    expect(change?.startedAt).toBeGreaterThanOrEqual(startedAt);
    expect(change?.startedAt).toBeLessThanOrEqual(Date.now());

    await call; // answered, but the process is still there
    expect(r.runningChanges()).toHaveLength(1);
    children[0]?.exit(0);
    await settle();
    expect(r.runningChanges()).toEqual([]);
    release();
  });

  test("an apply over its budget still counts while its process finishes its state", async () => {
    const { r, children } = runner("hang", {
      timeoutsMs: { iac_terraform_apply: 20 },
      escalateAfterMs: 60_000,
    });
    const { call, release } = await startApply(r);
    await expect(call).rejects.toThrow("may be partly changed");
    expect(r.runningChanges()).toHaveLength(1);
    children[0]?.exit(0);
    await settle();
    expect(r.runningChanges()).toEqual([]);
    release();
  });

  test("a change that fails before its process starts is over", async () => {
    const { r } = runner("answer", {
      spawnChild: () => {
        throw new Error("no such program");
      },
    });
    const { call, release } = await startApply(r);
    await expect(call).rejects.toThrow("no such program");
    expect(r.runningChanges()).toEqual([]);
    release();
    // Refused by its own checks: no open run.
    await expect(r.execute("iac_terraform_apply", APPLY_INPUT)).rejects.toThrow("no active run");
    expect(r.runningChanges()).toEqual([]);
  });

  test("a plan is not a change", async () => {
    const { r, children } = runner("answer-linger");
    const run = await openRun(r);
    const call = r.execute("iac_terraform_plan", PLAN_INPUT);
    await settle();
    expect(children).toHaveLength(1);
    expect(r.runningChanges()).toEqual([]);
    children[0]?.exit(0);
    await call;
    run.release();
  });
});

describe("a gateway that is going to stop", () => {
  test("refuses a new change and still runs a plan", async () => {
    const { r, children } = runner("answer");
    r.refuseNewChanges();
    const { call, release } = await startApply(r);
    await expect(call).rejects.toThrow("iac: the gateway is stopping");
    await expect(
      r.execute("k8s_pod_delete", { context: "c", namespace: "n", name: "p" }),
    ).rejects.toThrow("kubernetes: the gateway is stopping");
    expect(children).toHaveLength(0);
    expect(r.runningChanges()).toEqual([]);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    expect(children).toHaveLength(1);
    release();
  });

  test("lets a running change go on until stop(), and a second stop() waits for the first", async () => {
    const { r, children } = runner("hang-ignore-term", { stopGraceMs: 60, stopKillWaitMs: 60 });
    const { release } = await startApply(r);
    await settle();
    r.refuseNewChanges();
    const child = children[0] as FakeChild;
    expect(child.inputClosed).toBe(false);
    expect(r.runningChanges()).toHaveLength(1);

    const first = r.stop();
    await settle(20);
    await Promise.all([first, r.stop()]);
    // One SIGTERM, then the SIGKILL: the second call did not start its own.
    expect(child.kills.slice(0, 2)).toEqual([false, true]);
    await settle();
    expect(r.runningChanges()).toEqual([]);
    release();
  });
});
