import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";

import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import type { ProcessImageLookup } from "../lib/process-identity.ts";
import type { StopDeps } from "./stop.ts";

const mod = await import("./stop.ts");
const { decideStopAction, runStop } = mod;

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

  it("attempts to signal the recorded pid when state is present", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 2_147_483_640 } });
    await runStop([]);
    expect(out.stdout).not.toContain("No gateway state found");
  });
});

describe("runStop checks which process the recorded pid is before signalling", () => {
  type Kill = { pid: number; signal: string };

  /**
   * `afterKill` is what the pid looks like once signalled: dead by default (the gateway exits),
   * or a lookup that keeps answering for a gateway that does not exit.
   */
  function harness(
    lookup: ProcessImageLookup | (() => Promise<ProcessImageLookup>),
    afterKill: ProcessImageLookup = { status: "dead" },
  ) {
    const kills: Kill[] = [];
    let removed = 0;
    const lookedUp: number[] = [];
    const deps: Partial<StopDeps> = {
      lookupProcessImage: async (pid) => {
        lookedUp.push(pid);
        if (kills.length > 0) return afterKill;
        return typeof lookup === "function" ? lookup() : lookup;
      },
      kill: (pid, signal) => {
        kills.push({ pid, signal });
      },
      sleep: async () => undefined,
      exitWaitMs: 300,
      removeStateFile: async () => {
        removed += 1;
      },
      platform: "win32",
    };
    return {
      deps,
      kills,
      lookedUp,
      removed: (): number => removed,
    };
  }

  beforeEach(() => {
    out.reset();
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 2_147_483_640 } });
  });
  afterEach(() => {
    clearFixture();
  });

  it("signals a live Nimbus gateway, waits for it to exit, then removes the state file", async () => {
    const h = harness({ status: "alive", image: "nimbus-gateway.exe" });
    await runStop([], h.deps);
    expect(h.lookedUp).toEqual([2_147_483_640, 2_147_483_640]);
    expect(h.kills).toEqual([{ pid: 2_147_483_640, signal: "SIGTERM" }]);
    expect(h.removed()).toBe(1);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("keeps the state file and exits 1 when the gateway is still running after the wait", async () => {
    const h = harness(
      { status: "alive", image: "nimbus-gateway.exe" },
      { status: "alive", image: "nimbus-gateway.exe" },
    );
    try {
      await runStop([], h.deps);
      expect(h.kills).toHaveLength(1);
      expect(h.removed()).toBe(0);
      expect(process.exitCode).toBe(1);
      // 300 ms at 100 ms a round: three polls, then the final look.
      expect(h.lookedUp).toHaveLength(1 + 3 + 1);
    } finally {
      process.exitCode = 0;
    }
  });

  it("counts a pid that is now another program's as exited", async () => {
    const h = harness(
      { status: "alive", image: "nimbus-gateway.exe" },
      { status: "alive", image: "chrome.exe" },
    );
    await runStop([], h.deps);
    expect(h.removed()).toBe(1);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it("keeps waiting through a failed lookup after the signal", async () => {
    let n = 0;
    const h = harness({ status: "alive", image: "nimbus-gateway.exe" });
    const base = h.deps.lookupProcessImage;
    h.deps = {
      ...h.deps,
      lookupProcessImage: async (pid) => {
        if (h.kills.length > 0 && n++ === 0) return { status: "unknown", detail: "busy" };
        return base ? base(pid) : { status: "dead" };
      },
    };
    await runStop([], h.deps);
    expect(h.removed()).toBe(1);
  });

  it("signals a gateway run from source under bun", async () => {
    const h = harness({ status: "alive", image: "bun.exe" });
    await runStop([], h.deps);
    expect(h.kills).toEqual([{ pid: 2_147_483_640, signal: "SIGTERM" }]);
  });

  it("does not signal a dead pid; removes the stale state file and says so", async () => {
    const h = harness({ status: "dead" });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(1);
    expect(out.stdout).toContain("Gateway pid 2147483640 is not running");
  });

  it("does not signal a pid now owned by an unrelated process", async () => {
    const h = harness({ status: "alive", image: "chrome.exe" });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(1);
    expect(out.stdout).toContain("chrome.exe");
    expect(out.stdout).toContain("not a Nimbus gateway");
  });

  for (const [label, lookup] of [
    ["dead", { status: "dead" }],
    ["foreign", { status: "alive", image: "chrome.exe" }],
  ] as const) {
    it(`says the stale file remains when it cannot be removed (${label} pid)`, async () => {
      const h = harness(lookup);
      h.deps = {
        ...h.deps,
        removeStateFile: async () => {
          throw new Error("EBUSY");
        },
      };
      await runStop([], h.deps);
      expect(h.kills).toEqual([]);
      expect(out.stdout).not.toContain("Removed the stale");
      expect(out.stdout).not.toContain("removed the stale");
      expect(out.stdout).toContain("could not be removed");
    });
  }

  it("counts a state file that is already gone as removed", async () => {
    const h = harness({ status: "dead" });
    h.deps = {
      ...h.deps,
      removeStateFile: async () => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      },
    };
    await runStop([], h.deps);
    expect(out.stdout).toContain("Removed the stale gateway state file.");
  });

  it("never signals when the lookup fails, and keeps the state file", async () => {
    const h = harness({ status: "unknown", detail: "tasklist could not be started" });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
    expect(out.stdout).toContain("Could not confirm");
    expect(out.stdout).toContain("2147483640");
  });

  it("never signals when the lookup throws", async () => {
    const h = harness(async () => {
      throw new Error("boom");
    });
    await runStop([], h.deps);
    expect(h.kills).toEqual([]);
    expect(h.removed()).toBe(0);
  });

  it("never signals pid 0 (on POSIX that is the whole process group)", async () => {
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH, pid: 0 } });
    const h = harness({ status: "alive", image: "nimbus-gateway" });
    await runStop([], h.deps);
    expect(h.lookedUp).toEqual([]);
    expect(h.kills).toEqual([]);
  });
});
