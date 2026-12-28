import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContainerGrantRevoker } from "../../platform/sandbox/win32-grant-revoke.ts";
import { IAC_PREFLIGHT_REFUSALS } from "../connector-writes/iac-limits.ts";
import type { IacGrantLedger, IacLedgerEntry, IacRunnerDeps } from "./iac-runner.ts";
import { type FakeChild, setupIacRunnerTests } from "./testing/iac-runner.test-helpers.ts";

const { root, work, iacRoot, GRANTS, runner, openRun, PLAN_INPUT } = setupIacRunnerTests();

describe("the Windows ledger and revoke", () => {
  function ledgerOf(initial: IacLedgerEntry[]): IacGrantLedger & { entries: IacLedgerEntry[] } {
    const l = {
      entries: initial,
      load: () => l.entries,
      save: (e: readonly IacLedgerEntry[]) => {
        l.entries = [...e];
      },
    };
    return l;
  }
  function revoking(log: string[], fail = false): (id: string) => AppContainerGrantRevoker {
    return (id) => ({
      active: true,
      revoke: async (p) => {
        log.push(`${id}:${p.length}`);
        if (fail) throw new Error("helper failed");
      },
    });
  }

  test("earlier entries are revoked BEFORE the spawn, this spawn is recorded, and it is dropped after exit", async () => {
    const log: string[] = [];
    const ledger = ledgerOf([{ id: "old.profile", paths: ["/gone"] }]);
    const { r, children } = runner("answer", {
      platform: "win32",
      revokerFor: revoking(log),
      ledger,
    });
    // pathDeps platform stays the host's; the runner only uses `platform` for the revoker and trees.
    const run = await openRun(r);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    expect(log[0]).toBe("old.profile:1");
    expect(children).toHaveLength(1);
    await new Promise((res) => setTimeout(res, 30));
    expect(ledger.entries).toEqual([]);
    expect(log.length).toBeGreaterThanOrEqual(2);
    run.release();
  });

  test("a failed revoke refuses the spawn (fail closed) and the stale entry stays", async () => {
    const ledger = ledgerOf([{ id: "old.profile", paths: ["/gone"] }]);
    const { r, children } = runner("answer", {
      platform: "win32",
      revokerFor: revoking([], true),
      ledger,
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("helper failed");
    expect(children).toEqual([]);
    expect(ledger.entries.map((e) => e.id)).toEqual(["old.profile"]);
    run.release();
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("off Windows nothing is revoked and no ledger is touched", async () => {
    const ledger = ledgerOf([]);
    const saved: unknown[] = [];
    ledger.save = (e) => {
      saved.push(e);
    };
    const { r } = runner("answer", { ledger });
    const run = await openRun(r);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    expect(saved).toEqual([]);
    run.release();
  });
});

describe("the Windows ledger keeps one entry per live profile (review item 1)", () => {
  const second = join(root, "work-two");
  mkdirSync(second, { recursive: true });
  const two = (): Partial<IacRunnerDeps> => ({
    grants: () => ({ ...GRANTS, workdirs: [work, second] }),
    timeoutsMs: { iac_terraform_plan: 5_000, iac_terraform_apply: 5_000 },
  });

  function ledgerOf(initial: IacLedgerEntry[]): IacGrantLedger & { entries: IacLedgerEntry[] } {
    const l = {
      entries: initial,
      load: () => l.entries,
      save: (e: readonly IacLedgerEntry[]) => {
        l.entries = [...e];
      },
    };
    return l;
  }

  test("a second spawn leaves the still-running first spawn's entry and ACEs alone", async () => {
    const log: string[] = [];
    const ledger = ledgerOf([{ id: "stale.crash", paths: ["/gone"] }]);
    const { r, children } = runner("hang", {
      ...two(),
      platform: "win32",
      ledger,
      revokerFor: (id) => ({
        active: true,
        revoke: async () => {
          log.push(id);
        },
      }),
    });
    const a = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    const b = await r.preflight("iac_terraform_apply", { workingDirectory: second });
    if (!a.ok || !b.ok) throw new Error("preflight refused");
    const first = r.execute("iac_terraform_plan", { workingDirectory: work });
    first.catch(() => undefined);
    await new Promise((res) => setTimeout(res, 30));
    const firstId = ledger.entries.find((e) => e.id !== "stale.crash")?.id;
    expect(firstId).toBeDefined();
    expect(ledger.entries.map((e) => e.id)).not.toContain("stale.crash"); // revoked and dropped
    log.length = 0;
    const secondCall = r.execute("iac_terraform_plan", { workingDirectory: second });
    secondCall.catch(() => undefined);
    await new Promise((res) => setTimeout(res, 30));
    // The first child is alive: its entry is untouched and was never revoked.
    expect(log).not.toContain(firstId as string);
    expect(ledger.entries).toHaveLength(2);
    expect(ledger.entries.map((e) => e.id)).toContain(firstId as string);
    // Once a child is gone its own entry is revoked and removed, and only its own.
    (children[0] as FakeChild).exit(0);
    await new Promise((res) => setTimeout(res, 30));
    expect(ledger.entries.map((e) => e.id)).not.toContain(firstId as string);
    expect(ledger.entries).toHaveLength(1);
    (children[1] as FakeChild).exit(0);
    await new Promise((res) => setTimeout(res, 30));
    expect(ledger.entries).toEqual([]);
    a.release();
    b.release();
  });

  test("an entry whose revoke failed is not running: the next spawn retries it", async () => {
    let fail = true;
    const ledger = ledgerOf([]);
    const { r, children } = runner("answer", {
      platform: "win32",
      ledger,
      revokerFor: () => ({
        active: true,
        revoke: async () => {
          if (fail) throw new Error("helper failed");
        },
      }),
    });
    const run = await openRun(r);
    await r.execute("iac_terraform_plan", PLAN_INPUT);
    await new Promise((res) => setTimeout(res, 30));
    expect(ledger.entries).toHaveLength(1); // its release failed: kept
    fail = false;
    await r.execute("iac_terraform_plan", PLAN_INPUT); // revokes the leftover, then records its own
    await new Promise((res) => setTimeout(res, 30));
    expect(ledger.entries).toEqual([]);
    expect(children).toHaveLength(2);
    run.release();
  });

  test("a spawn that throws after the grants were recorded releases them", async () => {
    const log: string[] = [];
    const ledger = ledgerOf([]);
    const { r } = runner("answer", {
      platform: "win32",
      ledger,
      revokerFor: (id) => ({
        active: true,
        revoke: async () => {
          log.push(id);
        },
      }),
      spawnChild: () => {
        throw new Error("no sandbox");
      },
    });
    const run = await openRun(r);
    await expect(r.execute("iac_terraform_plan", PLAN_INPUT)).rejects.toThrow("no sandbox");
    expect(ledger.entries).toEqual([]);
    expect(log.length).toBeGreaterThan(0);
    run.release();
  });
});

describe("a child a previous gateway left (review item 7, boot sweep)", () => {
  const live = (): string => join(iacRoot, "live-children.json");
  /** Waits for `check`, at most two seconds; the test's own expectation then says what is missing. */
  const until = async (check: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(10);
  };

  test("a recorded child that is still alive stops the sweep and locks its workdir", async () => {
    const removed: string[] = [];
    mkdirSync(iacRoot, { recursive: true });
    writeFileSync(live(), JSON.stringify([{ pid: 4242, workdir: work }]));
    let alive = true;
    const { r } = runner("answer", {
      isPidAlive: () => alive,
      removeTree: (p) => {
        removed.push(p);
      },
    });
    const refused = await r.preflight("iac_terraform_apply", { workingDirectory: work });
    expect(refused).toEqual({
      ok: false,
      reason: "iac: another run is using this working directory",
    });
    expect(removed).toEqual([]); // the run directories are left alone while it may be alive
    alive = false;
    expect((await r.preflight("iac_terraform_apply", { workingDirectory: work })).ok).toBe(true);
  });

  test("a dead recorded child is swept; an unreadable record fails closed once", async () => {
    mkdirSync(iacRoot, { recursive: true });
    writeFileSync(live(), JSON.stringify([{ pid: 4243 }]));
    const dead = runner("answer", { isPidAlive: () => false });
    const swept: string[] = [];
    (dead.r as unknown as { removeTree: (p: string) => void }).removeTree = (p) => {
      swept.push(p);
    };
    await dead.r.preflight("iac_cloudformation_deploy", {});
    expect(swept).toHaveLength(5); // staging, approved, scratch, cwd and (D3a) kube
    writeFileSync(live(), "not json");
    const bad = runner("answer");
    const kept: string[] = [];
    (bad.r as unknown as { removeTree: (p: string) => void }).removeTree = (p) => {
      kept.push(p);
    };
    await bad.r.preflight("iac_cloudformation_deploy", {});
    expect(kept).toEqual([]);
  });

  test("an unreadable record refuses every run, is kept as it is, and is used once it reads (review)", async () => {
    mkdirSync(iacRoot, { recursive: true });
    writeFileSync(live(), "{truncated");
    const removed: string[] = [];
    let alive = true;
    const { r } = runner("answer", {
      isPidAlive: () => alive,
      removeTree: (p) => {
        removed.push(p);
      },
    });
    const refusal = { ok: false as const, reason: IAC_PREFLIGHT_REFUSALS.liveRecordUnreadable };
    expect(await r.preflight("iac_terraform_apply", { workingDirectory: work })).toEqual(refusal);
    expect(await r.preflight("iac_cloudformation_deploy", {})).toEqual(refusal);
    expect(readFileSync(live(), "utf8")).toBe("{truncated"); // never reset
    expect(removed).toEqual([]);
    // Once it reads, its live child still locks that workdir, and nothing is deleted this boot.
    writeFileSync(live(), JSON.stringify([{ pid: 4244, workdir: work }]));
    expect(await r.preflight("iac_terraform_apply", { workingDirectory: work })).toEqual({
      ok: false,
      reason: IAC_PREFLIGHT_REFUSALS.busy,
    });
    alive = false;
    const run = await openRun(r);
    run.release();
    // Only this run's own staging directory goes; the boot sweep's roots are never removed.
    const sweepRoots = ["staging", "approved", "scratch", "cwd"].map((d) => join(iacRoot, d));
    expect(removed.filter((p) => sweepRoots.includes(p))).toEqual([]);
  });

  test("the record is written by rename, so no partial file is left behind", async () => {
    rmSync(live(), { force: true });
    const { r } = runner("answer", { isPidAlive: () => false });
    const run = await openRun(r);
    run.release();
    expect(JSON.parse(readFileSync(live(), "utf8"))).toEqual([]);
    expect(existsSync(`${live()}.tmp`)).toBe(false);
  });

  test("a started child is recorded with its workdir and forgotten when it exits", async () => {
    rmSync(live(), { force: true });
    const { r, children } = runner("hang", { timeoutsMs: { iac_terraform_plan: 60_000 } });
    const run = await openRun(r);
    const spawned = r.execute("iac_terraform_plan", PLAN_INPUT).catch((e: unknown) => e);
    await until(() => children.length > 0 && existsSync(live()));
    const recorded = (): unknown => JSON.parse(readFileSync(live(), "utf8"));
    const child = children[0] as FakeChild;
    expect(recorded()).toEqual([{ pid: child.pid, workdir: work }]);
    child.exit(0);
    expect(await spawned).toBeInstanceOf(Error);
    expect(recorded()).toEqual([]);
    run.release();
  });
});
