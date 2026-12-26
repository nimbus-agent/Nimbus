/** `nimbus init` with a gateway already running: when it offers the restart, and what it does then. */

import { afterEach, describe, expect, test } from "bun:test";

import type { RestartCheck } from "./init/types.ts";
import { applyInitPlan, INIT_EXIT, type InitDeps, initPlan, runInit } from "./init.ts";
import { setupInitTests, withCiTrue, withCiUnset } from "./testing/init.test-helpers.ts";

const fixture = setupInitTests();

const IDLE: RestartCheck = {
  rootLoaded: false,
  pendingApprovals: 0,
  runningTasks: 0,
  desktopApp: false,
};

afterEach(() => {
  process.exitCode = 0;
});

function running(over: Partial<InitDeps> = {}, answer = true) {
  const asked: boolean[] = [];
  const steps: string[] = [];
  const { deps, rec } = fixture.fakeDeps({
    gatewayRunning: async () => true,
    interactive: true,
    // Loaded once it has started again, as a real gateway is.
    restartCheck: async () => ({ ...IDLE, rootLoaded: steps.includes("start") }),
    confirmRestart: async (preselectYes) => {
      asked.push(preselectYes);
      return answer;
    },
    stopGateway: async () => {
      steps.push("stop");
      return true;
    },
    startGateway: async () => {
      steps.push("start");
      return true;
    },
    syncFilesystem: async () => {
      steps.push("sync");
    },
    ...over,
  });
  const text = () => [...rec.out, ...rec.err].join("\n");
  return { deps, asked, steps, text };
}

function configureRoot(): void {
  const opts = { cwd: fixture.repo, configDir: fixture.configDir };
  applyInitPlan(initPlan(opts), opts);
}

describe("nimbus init with a running gateway", () => {
  test("Yes restarts the gateway and indexes", async () => {
    await withCiUnset(async () => {
      const r = running();
      await runInit([], r.deps);
      expect(r.asked).toEqual([true]);
      expect(r.steps).toEqual(["stop", "start", "sync"]);
      expect(process.exitCode).toBe(INIT_EXIT.ok);
    });
  });

  test("No leaves the gateway alone, says how to restart, and exits 3", async () => {
    await withCiUnset(async () => {
      const r = running({}, false);
      await runInit([], r.deps);
      expect(r.steps).toEqual([]);
      expect(r.text()).toContain("nimbus stop");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("waiting approvals and running tasks are named, and No is preselected", async () => {
    await withCiUnset(async () => {
      const r = running(
        { restartCheck: async () => ({ ...IDLE, pendingApprovals: 1, runningTasks: 2 }) },
        false,
      );
      await runInit([], r.deps);
      expect(r.asked).toEqual([false]);
      expect(r.text()).toContain("1 approval is waiting for an answer");
      expect(r.text()).toContain("2 tasks are running");
    });
  });

  test("a gateway that cannot answer the check is said to be unchecked, and No is preselected", async () => {
    await withCiUnset(async () => {
      const r = running({ restartCheck: async () => null });
      await runInit([], r.deps);
      expect(r.asked).toEqual([false]);
      expect(r.text()).toContain("could not check");
      expect(r.steps).toEqual(["stop", "start", "sync"]);
    });
  });

  test("the desktop app's gateway is never stopped: the app is named instead", async () => {
    await withCiUnset(async () => {
      const r = running({ restartCheck: async () => ({ ...IDLE, desktopApp: true }) });
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.steps).toEqual([]);
      expect(r.text()).toContain("desktop app");
      expect(r.text()).toContain("Quit Nimbus");
      expect(r.text()).not.toContain("nimbus start");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("without a terminal, or with CI=true, nothing is asked", async () => {
    await withCiUnset(async () => {
      const r = running({ interactive: false });
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.text()).toContain("nimbus stop");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
    await withCiTrue(async () => {
      const r = running();
      configureRoot();
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.steps).toEqual([]);
    });
  });

  test("a gateway this command could not start again is not stopped", async () => {
    await withCiUnset(async () => {
      const r = running({ restartRefusal: () => "Only systemd can start it." });
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.steps).toEqual([]);
      expect(r.text()).toContain("Only systemd can start it.");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("a gateway that did not stop is not started a second time", async () => {
    await withCiUnset(async () => {
      const r = running({ stopGateway: async () => false });
      await runInit([], r.deps);
      expect(r.steps).toEqual([]);
      expect(r.text()).toContain("did not stop");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("a state file nothing answers for is not a running gateway: one is started", async () => {
    await withCiUnset(async () => {
      const r = running();
      const loaded = r.deps.restartCheck;
      r.deps.restartCheck = async (root) =>
        r.steps.includes("start") ? await loaded(root) : "unreachable";
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.steps).toEqual(["start", "sync"]);
      expect(process.exitCode).toBe(INIT_EXIT.ok);
    });
  });

  test("a live gateway that does not answer is neither stopped nor joined by a second one", async () => {
    await withCiUnset(async () => {
      const r = running({ restartCheck: async () => "silent" });
      await runInit([], r.deps);
      expect(r.asked).toEqual([]);
      expect(r.steps).toEqual([]);
      expect(r.text()).toContain("does not answer");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("after the start, one lost answer is asked for again; two are not success", async () => {
    await withCiUnset(async () => {
      for (const [lost, steps] of [
        [1, ["stop", "start", "sync"]],
        [2, ["stop", "start"]],
      ] as const) {
        const r = running();
        const answer = r.deps.restartCheck;
        let left: number = lost;
        r.deps.restartCheck = async (root) => {
          if (!r.steps.includes("start") || left === 0) return await answer(root);
          left -= 1;
          return "silent";
        };
        await runInit([], r.deps);
        expect(r.steps).toEqual([...steps]);
        expect(process.exitCode).toBe(lost === 1 ? INIT_EXIT.ok : INIT_EXIT.notIndexed);
      }
    });
  });

  test("a gateway that restarts without the folder is not reported as indexed", async () => {
    await withCiUnset(async () => {
      const r = running({ restartCheck: async () => IDLE });
      await runInit([], r.deps);
      expect(r.steps).toEqual(["stop", "start"]);
      expect(r.text()).toContain("profile");
      expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
    });
  });

  test("a fresh start that does not load the folder is not reported as indexed either", async () => {
    const r = running({ gatewayRunning: async () => false, restartCheck: async () => IDLE });
    await runInit([], r.deps);
    expect(r.steps).toEqual(["start"]);
    expect(r.text()).toContain("profile");
    expect(process.exitCode).toBe(INIT_EXIT.notIndexed);
  });

  test("the passphrase the new gateway will want is mentioned before the question", async () => {
    await withCiUnset(async () => {
      const r = running({ restartNeedsPassphrase: () => true }, false);
      await runInit([], r.deps);
      expect(r.text()).toContain("vault passphrase");
      expect(r.asked).toEqual([true]);
    });
  });

  test("a restart that never comes up exits 2", async () => {
    await withCiUnset(async () => {
      const r = running({ startGateway: async () => false });
      await runInit([], r.deps);
      expect(process.exitCode).toBe(INIT_EXIT.gatewayUnavailable);
    });
  });

  test("re-running after a No asks again: a configured folder is not a loaded one", async () => {
    await withCiUnset(async () => {
      configureRoot();
      const r = running();
      await runInit([], r.deps);
      expect(r.asked).toEqual([true]);
      expect(r.steps).toEqual(["stop", "start", "sync"]);
    });
  });

  test("a loaded folder is indexed at once; so is a configured one an older gateway cannot check", async () => {
    await withCiUnset(async () => {
      configureRoot();
      for (const check of [{ ...IDLE, rootLoaded: true }, null]) {
        const r = running({ restartCheck: async () => check });
        await runInit([], r.deps);
        expect(r.asked).toEqual([]);
        expect(r.steps).toEqual(["sync"]);
      }
    });
  });
});
