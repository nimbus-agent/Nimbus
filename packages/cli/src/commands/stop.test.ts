import { afterAll, afterEach, beforeEach, describe, expect, it, test } from "bun:test";

import {
  clearFixture,
  FAKE_SOCKET_PATH,
  fakePath,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { ProcessImageLookup } from "../lib/process-identity.ts";
import type { StopAnswer } from "./stop/ask-gateway.ts";
import type { StopDeps } from "./stop.ts";

const mod = await import("./stop.ts");
const { decideStopAction, processIsGone, runStop, STOP_REFUSED_EXIT_CODE } = mod;

const PID = 2_147_483_640;
const GATEWAY: ProcessImageLookup = { status: "alive", image: "nimbus-gateway.exe" };
const FOREIGN: ProcessImageLookup = { status: "alive", image: "chrome.exe" };
const FAILED: ProcessImageLookup = { status: "unknown", detail: "tasklist could not be started" };
const APPLY = { what: "Terraform apply", startedAt: new Date(2026, 11, 29, 14, 2).getTime() };

const out = captureOutput();

afterAll(() => {
  out.restore();
});

describe("decideStopAction", () => {
  it("returns no-state when state file is undefined", () => {
    expect(decideStopAction(undefined)).toEqual({
      action: "no-state",
      reason: "no gateway state recorded",
    });
  });

  it("returns signal+pid when state present", () => {
    expect(decideStopAction({ pid: 1234 })).toEqual({ action: "signal", pid: 1234 });
  });

  it("propagates the pid faithfully (including 0 as a valid number)", () => {
    expect(decideStopAction({ pid: 0 })).toEqual({ action: "signal", pid: 0 });
  });
});

describe("processIsGone", () => {
  const failing = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code });
  };

  test("only a pid without a process is gone; one that may not be signalled still runs", () => {
    expect(processIsGone(7, () => true)).toBe(false);
    expect(processIsGone(7, failing("ESRCH"))).toBe(true);
    expect(processIsGone(7, failing("EPERM"))).toBe(false);
  });

  test("this process is there, a pid no system hands out is not", () => {
    expect(processIsGone(process.pid)).toBe(false);
    expect(processIsGone(PID)).toBe(true);
  });
});

describe("runStop dispatcher", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("logs the absence message when no gateway state is recorded", async () => {
    setFixture({});
    await runStop([]);
    expect(out.stdout).toContain("No gateway state found");
  });

  it("looks at the recorded pid when state is present", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: PID } });
    await runStop([]);
    expect(out.stdout).toContain(`Gateway pid ${String(PID)} is not running`);
  });
});

/** What the recorded process does; every time is in milliseconds from the start of the command. */
type World = {
  /** What the pid is at the first look, and from then on while it lives. */
  readonly image?: ProcessImageLookup;
  /** What the pid is once `from` has passed: another program, or a lookup that fails. */
  readonly later?: { readonly from: number; readonly image: ProcessImageLookup };
  readonly answer?: StopAnswer;
  readonly answerMs?: number;
  readonly lookupMs?: number;
  /** When the process ends without a signal. */
  readonly endsAt?: number;
  /** How long after the signal it ends; never when absent. */
  readonly endsAfterSignalMs?: number;
};

function harness(world: World) {
  let now = 0;
  let endsAt = world.endsAt ?? Number.POSITIVE_INFINITY;
  let removed = 0;
  const kills: { pid: number; signal: string; at: number }[] = [];
  const lookedUp: number[] = [];
  const asked: { pid: number; socketPath: string; force: boolean; limitMs: number }[] = [];
  const deps: StopDeps = {
    lookupProcessImage: async (pid) => {
      lookedUp.push(pid);
      now += world.lookupMs ?? 0;
      if (now >= endsAt) return { status: "dead" };
      return world.later !== undefined && now >= world.later.from
        ? world.later.image
        : (world.image ?? GATEWAY);
    },
    ask: async ({ pid, socketPath }, force, limitMs) => {
      asked.push({ pid, socketPath, force, limitMs });
      now += world.answerMs ?? 0;
      return world.answer;
    },
    kill: (pid, signal) => {
      kills.push({ pid, signal, at: now });
      endsAt = Math.min(endsAt, now + (world.endsAfterSignalMs ?? Number.POSITIVE_INFINITY));
    },
    isGone: () => now >= endsAt,
    removeStateFile: async () => {
      removed += 1;
    },
    platform: "win32",
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  };
  return { deps, kills, lookedUp, asked, removed: () => removed, elapsed: () => now };
}

const AGREED: StopAnswer = { stopping: true, changes: [] };
const REFUSED: StopAnswer = { stopping: false, changes: [APPLY] };

beforeEach(() => {
  out.reset();
  process.exitCode = 0;
  setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: PID } });
});
afterEach(() => {
  clearFixture();
  process.exitCode = 0;
});

describe("nimbus stop asks the gateway first", () => {
  test("a gateway that agrees ends by itself: nothing is signalled", async () => {
    const h = harness({ answer: AGREED, endsAt: 1_500 });
    await runStop([], h.deps);
    expect(h.asked).toEqual([
      { pid: PID, socketPath: FAKE_SOCKET_PATH, force: false, limitMs: 5_000 },
    ]);
    expect(h.kills).toEqual([]);
    expect(h.elapsed()).toBe(1_500);
    expect(h.removed()).toBe(1);
    expect(out.stdout).toContain("Gateway stopped");
    expect(out.stderr).toBe("");
    expect(process.exitCode).toBe(0);
  });

  test("a state file another gateway has written since stays", async () => {
    const h = harness({ answer: AGREED, endsAt: 300 });
    await runStop([], {
      ...h.deps,
      sleep: async (ms) => {
        setFixture({ gatewayState: { socketPath: fakePath("next.sock"), pid: 77 } });
        await h.deps.sleep(ms);
      },
    });
    expect(out.stdout).toContain("Gateway stopped");
    expect(h.removed()).toBe(0);
  });

  test("a running change refuses the stop: exit code 3, and everything stays as it was", async () => {
    const h = harness({ answer: REFUSED });
    await runStop([], h.deps);
    expect(process.exitCode).toBe(STOP_REFUSED_EXIT_CODE);
    expect(STOP_REFUSED_EXIT_CODE).toBe(3);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
    expect(h.elapsed()).toBe(0);
    expect(out.stdout).toContain("Nimbus was not stopped");
    expect(out.stdout).not.toContain("Gateway stopped");
    expect(out.stderr).toBe(
      [
        "An approved change is running: Terraform apply, started 14:02.",
        "Run `nimbus stop` again when it is done.",
        "`nimbus stop --force` stops now: it ends the change and can leave the infrastructure partly changed.",
        "",
      ].join("\n"),
    );
  });

  test("--force ends the change, says so, and gives the gateway 25 s", async () => {
    const h = harness({ answer: { stopping: true, changes: [APPLY] }, endsAt: 21_000 });
    await runStop(["--force"], h.deps);
    expect(h.asked.map((a) => a.force)).toEqual([true]);
    expect(h.kills).toEqual([]);
    expect(h.elapsed()).toBe(21_000);
    expect(out.stdout).toContain("Gateway stopped");
    expect(out.stderr).toContain("(Terraform apply, started 14:02) and may have been cut off");
    expect(process.exitCode).toBe(0);
  });

  test("a gateway that agreed and is still there gets the signal 2 s before the end", async () => {
    const h = harness({
      answer: AGREED,
      answerMs: 700,
      lookupMs: 340,
      endsAfterSignalMs: 100,
    });
    await runStop([], h.deps);
    expect(h.kills).toEqual([{ pid: PID, signal: "SIGTERM", at: expect.any(Number) }]);
    expect(h.kills[0]?.at).toBeGreaterThanOrEqual(10_000);
    expect(h.kills[0]?.at).toBeLessThan(10_500);
    expect(h.elapsed()).toBeLessThanOrEqual(12_000);
    expect(out.stdout).toContain("Gateway stopped");
    expect(h.removed()).toBe(1);
  });

  test("the signal is held back when the pid is another program's by then", async () => {
    const h = harness({ answer: AGREED, later: { from: 9_000, image: FOREIGN } });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(out.stdout).toContain("Gateway stopped");
    expect(h.removed()).toBe(1);
  });

  test("the signal is held back when the second lookup fails", async () => {
    const h = harness({ answer: AGREED, later: { from: 9_000, image: FAILED } });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
    expect(process.exitCode).toBe(1);
  });

  test("a gateway that outlives the signal keeps its state file: exit code 1 after 12 s", async () => {
    const h = harness({ answer: AGREED, answerMs: 4_000, lookupMs: 340 });
    await runStop([], h.deps);
    expect(h.kills).toHaveLength(1);
    expect(h.removed()).toBe(0);
    expect(h.elapsed()).toBeLessThan(12_500);
    expect(out.stdout).toContain(`Gateway pid ${String(PID)} is still running after 12 s`);
    expect(out.stdout).not.toContain("Gateway stopped");
    expect(process.exitCode).toBe(1);
  });
});

describe("a gateway that gives no usable answer is ended by the signal, as before", () => {
  test("at once, and the state file goes when the process is gone", async () => {
    const h = harness({ endsAfterSignalMs: 200 });
    await runStop([], h.deps);
    expect(h.kills).toEqual([{ pid: PID, signal: "SIGTERM", at: 0 }]);
    expect(h.elapsed()).toBe(200);
    expect(h.lookedUp).toEqual([PID, PID]);
    expect(h.removed()).toBe(1);
    expect(process.exitCode).toBe(0);
  });

  test("a silent one after the 5 s it had, and it may still take a while to end", async () => {
    const h = harness({ answerMs: 5_000, endsAfterSignalMs: 6_000 });
    await runStop([], h.deps);
    expect(h.kills).toEqual([{ pid: PID, signal: "SIGTERM", at: 5_000 }]);
    expect(h.elapsed()).toBe(11_000);
    expect(out.stdout).toContain("Gateway stopped");
  });

  test("a gateway run from source under bun is one too", async () => {
    const h = harness({ image: { status: "alive", image: "bun.exe" }, endsAfterSignalMs: 0 });
    await runStop([], h.deps);
    expect(h.kills).toHaveLength(1);
  });

  test("a kill that throws is not the end: the wait decides", async () => {
    const h = harness({ endsAt: 400 });
    await runStop([], {
      ...h.deps,
      kill: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
    });
    expect(out.stdout).toContain("Gateway stopped");
  });

  test("a pid that is another program's at the last look counts as exited", async () => {
    const h = harness({ later: { from: 11_900, image: FOREIGN } });
    await runStop([], h.deps);
    expect(h.kills).toHaveLength(1);
    expect(h.removed()).toBe(1);
    expect(process.exitCode).toBe(0);
  });
});

describe("runStop checks which process the recorded pid is before anything else", () => {
  it("does not ask or signal a dead pid; removes the stale state file and says so", async () => {
    const h = harness({ image: { status: "dead" } });
    await runStop([], h.deps);
    expect(h.asked).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(1);
    expect(out.stdout).toContain(`Gateway pid ${String(PID)} is not running`);
  });

  it("does not ask or signal a pid now owned by an unrelated process", async () => {
    const h = harness({ image: FOREIGN });
    await runStop([], h.deps);
    expect(h.asked).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(1);
    expect(out.stdout).toContain("chrome.exe");
    expect(out.stdout).toContain("not a Nimbus gateway");
  });

  for (const [label, image] of [
    ["dead", { status: "dead" }],
    ["foreign", FOREIGN],
  ] as const) {
    it(`says the stale file remains when it cannot be removed (${label} pid)`, async () => {
      const h = harness({ image });
      await runStop([], {
        ...h.deps,
        removeStateFile: async () => {
          throw new Error("EBUSY");
        },
      });
      expect(h.kills).toEqual([]);
      expect(out.stdout).not.toContain("Removed the stale");
      expect(out.stdout).toContain("could not be removed");
    });
  }

  it("counts a state file that is already gone as removed", async () => {
    const h = harness({ image: { status: "dead" } });
    await runStop([], {
      ...h.deps,
      removeStateFile: async () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    });
    expect(out.stdout).toContain("Removed the stale gateway state file.");
  });

  it("neither asks nor signals when the lookup fails, and keeps the state file", async () => {
    const h = harness({ image: FAILED });
    await runStop([], h.deps);
    expect(h.asked).toEqual([]);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
    expect(out.stdout).toContain("Could not confirm");
    expect(out.stdout).toContain(String(PID));
  });

  it("never signals when the lookup throws", async () => {
    const h = harness({});
    await runStop([], {
      ...h.deps,
      lookupProcessImage: async () => {
        throw new Error("boom");
      },
    });
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
  });

  it("never signals pid 0 (on POSIX that is the whole process group)", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 0 } });
    const h = harness({});
    await runStop([], h.deps);
    expect(h.lookedUp).toEqual([]);
    expect(h.asked).toEqual([]);
    expect(h.kills).toEqual([]);
  });
});
