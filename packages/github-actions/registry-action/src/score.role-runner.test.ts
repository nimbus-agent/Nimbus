import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { PassThrough } from "node:stream";
import {
  type KillProcess,
  ROLE_DRAIN_GRACE_MS,
  ROLE_KILL_BOUND_MS,
  ROLE_STDERR_TAIL_BYTES,
  ROLE_STDOUT_MAX_BYTES,
  ROLE_TIMEOUT_MS,
  type RoleRun,
  type RoleSpawnOptions,
  roleRunner,
  type SpawnLike,
} from "./score-role.ts";
import { setupScoreTests } from "./testing/score.test-helpers.ts";

setDefaultTimeout(60_000);

const fixture = setupScoreTests();

describe("the default role runner", () => {
  const POSIX = process.platform !== "win32";

  type Call = { file: string; args: string[]; opts: RoleSpawnOptions };

  /** A spawned process that does what the test tells it to, and records its kills. */
  class FakeChild extends EventEmitter {
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    readonly kills: Array<NodeJS.Signals | number | undefined> = [];
    exited = false;
    constructor(readonly pid: number | undefined) {
      super();
    }
    kill(signal?: NodeJS.Signals | number): boolean {
      this.kills.push(signal);
      return true;
    }
    /** Exits with `code` (or by `signal`) and, unless `holdStdio`, closes its stdio. */
    end(code: number | null, signal: NodeJS.Signals | null = null, holdStdio = false): void {
      this.exited = true;
      this.emit("exit", code, signal);
      if (holdStdio) return;
      this.stdout.end();
      this.stderr.end();
      this.emit("close", code, signal);
    }
  }

  interface Harness {
    spawn: SpawnLike;
    calls: Call[];
    children: FakeChild[];
    homeExisted: boolean[];
    groupKills: Array<[number, NodeJS.Signals]>;
    kill: KillProcess;
  }

  /** `behave` drives each spawned child; a group kill ends it by SIGKILL (holding its stdio open when told to). */
  function harness(
    behave: (child: FakeChild) => void,
    o: { pid?: number | undefined; holdStdioOnKill?: boolean } = {},
  ): Harness {
    const h: Harness = {
      calls: [],
      children: [],
      homeExisted: [],
      groupKills: [],
      spawn: (file, args, opts) => {
        h.calls.push({ file, args, opts });
        h.homeExisted.push(existsSync(opts.env["HOME"] ?? ""));
        const child = new FakeChild("pid" in o ? o.pid : 4242);
        h.children.push(child);
        queueMicrotask(() => behave(child));
        return child;
      },
      kill: (pid, signal) => {
        h.groupKills.push([pid, signal]);
        const child = h.children.find((c) => c.pid === -pid);
        // After the role exited, the sweep finds nothing left in the group.
        if (child === undefined || child.exited) {
          throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        }
        child.end(null, signal, o.holdStdioOnKill === true);
      },
    };
    return h;
  }

  /** Ends a child that a Windows `child.kill` was sent to, as the OS would. */
  function endOnChildKill(child: FakeChild, holdStdio = false): void {
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      const r = kill(signal);
      if (!child.exited) {
        child.end(null, "SIGKILL", holdStdio);
      }
      return r;
    };
  }

  const run = (h: Harness, timeoutMs?: number, rm?: (p: string) => void): Promise<RoleRun> =>
    roleRunner(
      h.spawn,
      () => fixture.scratch,
      rm,
      h.kill,
    )("/abs/nimbus-gateway", "/work/x", timeoutMs);

  test("spawns <gateway> __nimbus-eval --package <dir> --json, minimal env, no shell, own group on POSIX", async () => {
    const h = harness((c) => {
      c.stdout.write("{}\n");
      c.end(0);
    });
    const r = await run(h);
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0];
    expect(call?.file).toBe("/abs/nimbus-gateway");
    expect(call?.args).toEqual(["__nimbus-eval", "--package", "/work/x", "--json"]);
    expect(Object.keys(call?.opts.env ?? {}).sort()).toEqual(["HOME", "PATH"]);
    expect(call?.opts.env["PATH"]).toBe(process.env["PATH"] ?? "");
    expect(call?.opts.windowsHide).toBe(true);
    expect(call?.opts.shell).toBe(false);
    expect(call?.opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(call?.opts.detached).toBe(POSIX);
    // A fresh private HOME under the runner's temp dir, there during the run and gone after.
    const home = String(call?.opts.env["HOME"]);
    expect(dirname(home)).toBe(fixture.scratch);
    expect(h.homeExisted).toEqual([true]);
    expect(existsSync(home)).toBe(false);
    expect(ROLE_STDOUT_MAX_BYTES).toBe(8 * 1024 * 1024);
    expect(ROLE_TIMEOUT_MS).toBe(12 * 60_000);
    expect(r).toEqual({
      code: 0,
      stdout: "{}\n",
      stderrTail: "",
      timedOut: false,
      overflow: false,
    });
  });

  test("after a clean exit the role's group is swept on POSIX, and nothing is killed on Windows", async () => {
    const h = harness((c) => {
      c.end(0);
    });
    await run(h);
    expect(h.groupKills).toEqual(POSIX ? [[-4242, "SIGKILL"]] : []);
    expect(h.children[0]?.kills).toEqual([]);
  });

  test("the secrets in this process's environment never reach the role", async () => {
    const saved = process.env["INPUT_ROOT-KEY"];
    process.env["INPUT_ROOT-KEY"] = "secret";
    try {
      const h = harness((c) => {
        c.end(0);
      });
      await run(h);
      expect(JSON.stringify(h.calls[0]?.opts.env)).not.toContain("secret");
    } finally {
      if (saved === undefined) delete process.env["INPUT_ROOT-KEY"];
      else process.env["INPUT_ROOT-KEY"] = saved;
    }
  });

  test("at the deadline the whole group is SIGKILLed (the role alone on Windows) and the run is a timeout", async () => {
    // A role that never exits by itself and prints a little first.
    const h = harness((c) => {
      endOnChildKill(c);
      c.stdout.write("partial");
    });
    const started = Date.now();
    const r = await run(h, 100);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r).toMatchObject({ code: null, timedOut: true, overflow: false, stdout: "partial" });
    if (POSIX) {
      expect(h.groupKills[0]).toEqual([-4242, "SIGKILL"]);
      expect(h.children[0]?.kills).toEqual([]);
    } else {
      expect(h.groupKills).toEqual([]);
      expect(h.children[0]?.kills).toEqual(["SIGKILL"]);
    }
  });

  test("a process left holding the role's stdio cannot block the run: it resolves after the drain grace", async () => {
    // The kill ends the role, but its stdio never closes (an orphan still holds the pipes).
    const h = harness(
      (c) => {
        endOnChildKill(c, true);
        c.stderr.write("held\n");
      },
      { holdStdioOnKill: true },
    );
    const started = Date.now();
    const r = await run(h, 100);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(ROLE_DRAIN_GRACE_MS - 50);
    expect(took).toBeLessThan(ROLE_DRAIN_GRACE_MS + 10_000);
    expect(r).toMatchObject({ code: null, timedOut: true, stderrTail: "held\n" });
    // The streams are destroyed once the run resolves: nothing keeps reading them.
    expect(h.children[0]?.stdout.destroyed).toBe(true);
    expect(h.children[0]?.stderr.destroyed).toBe(true);
    expect(ROLE_DRAIN_GRACE_MS).toBe(2_000);
  });

  test("a deadline passed to the runner replaces the role timeout", async () => {
    const h = harness((c) => endOnChildKill(c));
    const r = await run(h, 50);
    expect(r.timedOut).toBe(true);
  });

  test("with no deadline given the role gets ROLE_TIMEOUT_MS; a given one is used as is", async () => {
    const spy = spyOn(globalThis, "setTimeout");
    try {
      const delays = async (timeoutMs?: number): Promise<unknown[]> => {
        spy.mockClear();
        await run(
          harness((c) => c.end(0)),
          timeoutMs,
        );
        return spy.mock.calls.map((call) => call[1]);
      };
      const omitted = await delays();
      expect(omitted).toContain(ROLE_TIMEOUT_MS);
      const given = await delays(90_000);
      expect(given).toContain(90_000);
      expect(given).not.toContain(ROLE_TIMEOUT_MS);
    } finally {
      spy.mockRestore();
    }
  });

  test("a kill that no exit follows still ends the run within ROLE_KILL_BOUND_MS, as a timeout", async () => {
    // Neither the group kill nor the role kill ends anything: a role stuck in the kernel.
    const h: Harness = harness(() => {});
    h.kill = (pid, signal) => {
      h.groupKills.push([pid, signal]);
    };
    const started = Date.now();
    const r = await run(h, 50);
    const took = Date.now() - started;
    expect(r).toMatchObject({ code: null, timedOut: true, overflow: false });
    expect(took).toBeGreaterThanOrEqual(ROLE_KILL_BOUND_MS - 100);
    expect(took).toBeLessThan(ROLE_KILL_BOUND_MS + 10_000);
    expect(ROLE_KILL_BOUND_MS).toBe(5_000);
  });

  test("an overflow kill that no exit follows still ends the run, as an overflow", async () => {
    const h: Harness = harness((c) => {
      c.stdout.write(Buffer.alloc(ROLE_STDOUT_MAX_BYTES + 1, 0x78));
    });
    h.kill = (pid, signal) => {
      h.groupKills.push([pid, signal]);
    };
    const r = await run(h, 60_000);
    expect(r).toMatchObject({ code: null, timedOut: false, overflow: true });
  });

  test("stdout past the cap after the exit is an overflow, but no kill is sent after the exit", async () => {
    // The role exits with its stdio held open; during the drain grace the stdout floods.
    const h = harness((c) => {
      c.end(0, null, true);
      c.stdout.write(Buffer.alloc(ROLE_STDOUT_MAX_BYTES + 1, 0x78));
    });
    const r = await run(h);
    expect(r).toMatchObject({ code: 0, overflow: true, timedOut: false });
    // Only the sweep at the exit itself (POSIX); nothing after it.
    expect(h.groupKills).toEqual(POSIX ? [[-4242, "SIGKILL"]] : []);
    expect(h.children[0]?.kills).toEqual([]);
  });

  test("a role that exits in time is not a timeout, and its deadline never fires later", async () => {
    const h = harness((c) => {
      c.end(0);
    });
    const r = await run(h, 200);
    await new Promise((res) => setTimeout(res, 400));
    expect(r.timedOut).toBe(false);
    expect(h.children[0]?.kills).toEqual([]);
    expect(h.groupKills.length).toBeLessThanOrEqual(1);
  });

  test("an exit code is reported with the stderr tail capped at 64 KiB, counted in bytes", async () => {
    const h = harness((c) => {
      // Multibyte text first, so a character count would keep more than 64 KiB of bytes.
      c.stderr.write("é".repeat(ROLE_STDERR_TAIL_BYTES));
      c.stderr.write("a".repeat(ROLE_STDERR_TAIL_BYTES - 4));
      c.stderr.write("TAIL");
      c.end(3);
    });
    const r = await run(h);
    expect(r.code).toBe(3);
    expect(r.timedOut).toBe(false);
    expect(r.overflow).toBe(false);
    expect(Buffer.byteLength(r.stderrTail)).toBe(ROLE_STDERR_TAIL_BYTES);
    expect(r.stderrTail).toBe(`${"a".repeat(ROLE_STDERR_TAIL_BYTES - 4)}TAIL`);
    expect(ROLE_STDERR_TAIL_BYTES).toBe(64 * 1024);
  });

  test("stderr does not count toward the stdout cap", async () => {
    const h = harness((c) => {
      c.stderr.write(Buffer.alloc(ROLE_STDOUT_MAX_BYTES + 1, 0x61));
      c.stdout.write("{}\n");
      c.end(0);
    });
    const r = await run(h);
    expect(r).toMatchObject({ code: 0, stdout: "{}\n", overflow: false });
    expect(Buffer.byteLength(r.stderrTail)).toBe(ROLE_STDERR_TAIL_BYTES);
  });

  test("stdout past the cap kills the group and is an overflow, not a timeout", async () => {
    const h = harness((c) => {
      endOnChildKill(c);
      c.stdout.write(Buffer.alloc(ROLE_STDOUT_MAX_BYTES, 0x78));
      c.stdout.write("y");
    });
    const r = await run(h);
    expect(r).toMatchObject({ code: null, timedOut: false, overflow: true });
    expect(r.stdout).toHaveLength(ROLE_STDOUT_MAX_BYTES);
    if (POSIX) expect(h.groupKills[0]).toEqual([-4242, "SIGKILL"]);
    else expect(h.children[0]?.kills).toEqual(["SIGKILL"]);
  });

  test("a group already gone (ESRCH) is not an error, and the role is not killed again", async () => {
    // The kill finds nothing (ESRCH), and the role exits on its own shortly after.
    const h: Harness = harness((c) => {
      setTimeout(() => {
        c.end(null, "SIGKILL");
      }, 300);
    });
    h.kill = (pid, signal) => {
      h.groupKills.push([pid, signal]);
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    };
    const r = await run(h, 50);
    expect(r.timedOut).toBe(true);
    expect(h.children[0]?.kills).toEqual(POSIX ? [] : ["SIGKILL"]);
  });

  test("a group kill that fails otherwise (EPERM) falls back to killing the role", async () => {
    const h: Harness = harness((c) => endOnChildKill(c));
    h.kill = (pid, signal) => {
      h.groupKills.push([pid, signal]);
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    };
    const r = await run(h, 50);
    expect(r.timedOut).toBe(true);
    expect(h.children[0]?.kills).toEqual(["SIGKILL"]);
  });

  test("a spawn failure (the error event, no pid) is no exit code and says why", async () => {
    const h = harness(
      (c) => {
        c.emit(
          "error",
          Object.assign(new Error("spawn /abs/nimbus-gateway ENOENT"), { code: "ENOENT" }),
        );
      },
      { pid: undefined },
    );
    const r = await run(h);
    expect(r).toMatchObject({ code: null, stdout: "", timedOut: false, overflow: false });
    expect(r.stderrTail).toBe("could not run the gateway: ENOENT\n");
  });

  test("an error event from a started role does not end the run; its exit does", async () => {
    const h = harness((c) => {
      c.emit("error", new Error("kill EPERM"));
      c.stdout.write("{}\n");
      c.end(0);
    });
    const r = await run(h);
    expect(r).toMatchObject({ code: 0, stdout: "{}\n" });
  });

  test("the run resolves exactly once, and HOME is removed exactly once", async () => {
    const removed: string[] = [];
    const h = harness((c) => {
      c.end(0);
      c.emit("close", 0, null);
      c.emit("exit", 0, null);
    });
    await run(h, undefined, (p) => {
      removed.push(p);
      rmSync(p, { recursive: true, force: true });
    });
    await new Promise((res) => setTimeout(res, ROLE_DRAIN_GRACE_MS + 200));
    expect(removed).toHaveLength(1);
  });

  test("a failure removing HOME still resolves the run", async () => {
    const h = harness((c) => {
      c.stdout.write("{}");
      c.end(0);
    });
    const removed: string[] = [];
    const r = await run(h, undefined, (p) => {
      removed.push(p);
      throw new Error("EBUSY: resource busy");
    });
    expect(r).toMatchObject({ code: 0, stdout: "{}" });
    expect(removed).toEqual([String(h.calls[0]?.opts.env["HOME"])]);
    rmSync(removed[0] ?? "", { recursive: true, force: true });
  });

  test("a failure removing HOME after a synchronous throw still resolves the run", async () => {
    const spawnThrows: SpawnLike = () => {
      throw new Error("spawn EINVAL");
    };
    let home = "";
    const r = await roleRunner(
      spawnThrows,
      () => fixture.scratch,
      (p) => {
        home = p;
        throw new Error("EBUSY");
      },
    )("/g", "/d");
    expect(r.code).toBeNull();
    expect(r.stderrTail).toContain("spawn EINVAL");
    rmSync(home, { recursive: true, force: true });
  });

  test("a synchronous throw from spawn is a failed run, and HOME is still removed", async () => {
    let home = "";
    const spawnThrows: SpawnLike = (_file, _args, opts) => {
      home = opts.env["HOME"] ?? "";
      throw new Error("spawn EINVAL");
    };
    const r = await roleRunner(spawnThrows, () => fixture.scratch)("/g", "/d");
    expect(r).toMatchObject({ code: null, stdout: "", timedOut: false, overflow: false });
    expect(r.stderrTail).toBe("could not start the gateway: spawn EINVAL");
    expect(existsSync(home)).toBe(false);
  });
});
