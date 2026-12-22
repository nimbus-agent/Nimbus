import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPLY_ESCALATE_AFTER_MS,
  callChildTool,
  escalationGraceMs,
  iacChildFromProcess,
} from "./iac-runner.ts";
import { FakeChild, setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

const { root, work, iacRoot, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

describe("a plan is settled only after its child has exited (review item 2)", () => {
  test("the plan call does not return while the child is alive, and returns once it is gone", async () => {
    const { r, children } = runner("answer-linger");
    const run = await openRun(r);
    let returned = false;
    const call = r.execute("iac_terraform_plan", PLAN_INPUT).then((v) => {
      returned = true;
      return v;
    });
    await new Promise((res) => setTimeout(res, 100));
    const child = children[0] as FakeChild;
    expect(child.sent.some((m) => m["method"] === "tools/call")).toBe(true);
    expect(child.exited).toBe(false);
    expect(returned).toBe(false); // the connector answered, but the process is still there
    child.exit(0);
    expect(await call).toEqual({ content: [{ type: "text", text: "{}" }] });
    expect(child.exited).toBe(true);
    run.release();
  });

  test("a child that never goes away fails the plan closed and keeps the run locked", async () => {
    const { r, children } = runner("answer-linger", { exitWaitMs: 50 });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("did not exit");
    run.release();
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(false);
    (children[0] as FakeChild).exit(0);
    await new Promise((res) => setTimeout(res, 30));
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("show, apply and the destroy plan's siblings do not wait: only a plan writes a file the gateway hashes", async () => {
    const { r, children } = runner("answer-linger");
    const run = await openRun(r);
    const approved = join(iacRoot, "approved", "e".repeat(32), "f".repeat(32));
    mkdirSync(approved, { recursive: true });
    const planFile = join(approved, "plan.tfplan");
    writeFileSync(planFile, "x");
    await r.execute("iac_terraform_show_json", { workingDirectory: work, planFile });
    expect(children[0]?.exited).toBe(false);
    children[0]?.exit(0);
    run.release();
  });
});

describe("lifecycle (review item 7)", () => {
  test("the SIGKILL grace is a minute for apply, destroy and deploy and three seconds for the rest", () => {
    for (const t of ["iac_terraform_apply", "iac_terraform_destroy", "iac_cloudformation_deploy"]) {
      expect(escalationGraceMs(t)).toBe(APPLY_ESCALATE_AFTER_MS);
    }
    expect(APPLY_ESCALATE_AFTER_MS).toBe(60_000);
    for (const t of [
      "iac_terraform_plan",
      "iac_terraform_show_json",
      "iac_cloudformation_changeset_create",
    ]) {
      expect(escalationGraceMs(t)).toBe(3_000);
    }
  });

  test("callChildTool arms the SIGKILL escalation with the grace it is given", async () => {
    const delays: number[] = [];
    const c = new FakeChild({ command: "x", args: [], env: {} }, "hang-ignore-term", {});
    const call = callChildTool(
      c,
      "t",
      {},
      10,
      "late",
      {
        set: ((fn: () => void, ms?: number) => {
          delays.push(ms ?? 0);
          return setTimeout(fn, ms === 60_000 ? 1_000_000 : ms);
        }) as typeof setTimeout,
        clear: clearTimeout,
      },
      60_000,
    );
    await expect(call.result).rejects.toThrow("late");
    expect(delays).toContain(60_000);
    c.exit(null);
    await call.exited;
  });

  test("an error event on a running process is not an exit; a failed spawn is", async () => {
    const live = spawn(process.execPath, ["-e", "setTimeout(()=>{},300)"], { stdio: "pipe" });
    const child = iacChildFromProcess(live);
    expect(child.pid).toBe(live.pid);
    let exits = 0;
    child.onExit(() => {
      exits += 1;
    });
    live.emit("error", new Error("kill failed"));
    await new Promise((res) => setTimeout(res, 20));
    expect(exits).toBe(0); // the process is still there: the lock must stay held
    await new Promise<void>((res) => live.once("close", () => res()));
    await new Promise((res) => setTimeout(res, 20));
    expect(exits).toBe(1);
    const failed = iacChildFromProcess(
      spawn(join(root, "no-such-binary-x"), [], { stdio: "pipe" }),
    );
    expect(failed.pid).toBeUndefined();
    expect(await new Promise<number | null>((res) => failed.onExit(res))).toBeNull();
  });

  test("stop() terminates live children, waits, kills the stubborn, and frees the run", async () => {
    const removed: string[] = [];
    const { r, children } = runner("hang-ignore-term", {
      timeoutsMs: { iac_terraform_plan: 60_000 },
      stopGraceMs: 40,
      removeTree: (p) => {
        removed.push(p);
      },
    });
    const run = await openRun(r);
    const call = r.execute("iac_terraform_plan", PLAN_INPUT);
    call.catch(() => undefined);
    await new Promise((res) => setTimeout(res, 30));
    run.release();
    removed.length = 0;
    await r.stop();
    const child = children[0] as FakeChild;
    expect(child.kills.slice(0, 2)).toEqual([false, true]);
    expect(child.exited).toBe(true);
    await new Promise((res) => setTimeout(res, 30));
    expect(removed.some((p) => p.includes("staging"))).toBe(true);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("stopping");
    expect(await r.preflight("iac_terraform_apply", { workingDirectory: work })).toEqual({
      ok: false,
      reason: "iac: the gateway is stopping",
    });
  });

  test("stop() frees nothing under a child that will not die", async () => {
    const removed: string[] = [];
    const { r, children } = runner("immortal", {
      timeoutsMs: { iac_terraform_plan: 60_000 },
      stopGraceMs: 20,
      stopKillWaitMs: 20,
      removeTree: (p) => {
        removed.push(p);
      },
    });
    const run = await openRun(r);
    const call = r.execute("iac_terraform_plan", PLAN_INPUT);
    call.catch(() => undefined);
    await new Promise((res) => setTimeout(res, 30));
    run.release();
    removed.length = 0;
    await r.stop();
    expect(children[0]?.exited).toBe(false);
    expect(removed.filter((p) => p.includes("staging"))).toEqual([]);
    children[0]?.exit(0);
  });

  test("stop() with nothing running resolves at once", async () => {
    await expect(runner("answer").r.stop()).resolves.toBeUndefined();
  });

  test("a child that appears after stop began is killed at once", async () => {
    const { r, children } = runner("hang", { timeoutsMs: { iac_terraform_plan: 60_000 } });
    const run = await openRun(r);
    const call = r.execute("iac_terraform_plan", PLAN_INPUT);
    call.catch(() => undefined);
    const stopping = r.stop(); // before the spawn finished
    await stopping;
    await new Promise((res) => setTimeout(res, 30));
    expect(children[0]?.exited).toBe(true);
    run.release();
  });
});
