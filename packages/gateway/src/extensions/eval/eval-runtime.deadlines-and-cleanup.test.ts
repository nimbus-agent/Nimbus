import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_STAGE_DIR_NAME } from "../../platform/sandbox/sandbox-cwd.ts";
import { SANDBOX_CWD_ENV } from "../../platform/sandbox/sandbox-policy.ts";
import { type EvalRuntimeDeps, runEvalSession } from "./eval-runtime.ts";
import { EVAL_STAGE_STALE_MS } from "./eval-source.ts";
import {
  codeOf,
  echo,
  exactCase,
  fakeFactory,
  hanging,
  SERVICE_ID,
  setupEvalRuntimeTests,
  type ToolImpl,
  text,
} from "./testing/eval-runtime.test-helpers.ts";

const fixture = setupEvalRuntimeTests();
const { source, deps, stageEntries } = fixture;

describe("runEvalSession", () => {
  test("canConfine refuses ⇒ ERR_EVAL_SANDBOX_UNAVAILABLE; nothing staged or spawned", async () => {
    const { createClient, created } = fakeFactory([{ tools: { echo } }]);
    let policyId = "";
    const code = await codeOf(
      runEvalSession(
        source([exactCase("a", "echo", "x")]),
        deps(createClient, {
          canConfine: (p) => {
            policyId = p.id;
            return p.permissions.network.length === 0 ? "no sandbox here" : null;
          },
        }),
      ),
    );
    expect(code).toBe("ERR_EVAL_SANDBOX_UNAVAILABLE");
    expect(policyId).toBe(`eval.${SERVICE_ID}`);
    expect(created).toHaveLength(0);
    expect(existsSync(join(fixture.sandboxDir, EXTENSION_STAGE_DIR_NAME))).toBe(false);
  });

  test("no time left before a case ⇒ ERR_EVAL_RUN_TIMEOUT; that case is never executed", async () => {
    let clock = 0;
    let called = 0;
    const counted: ToolImpl = async () => {
      called += 1;
      return text("x");
    };
    const { createClient, created } = fakeFactory([
      {
        tools: { counted },
        onList: () => {
          clock = 1_000;
        },
      },
    ]);
    const code = await codeOf(
      runEvalSession(
        source([exactCase("a", "counted", "x")]),
        deps(createClient, { runTimeoutMs: 1_000, now: () => clock }),
      ),
    );
    expect(code).toBe("ERR_EVAL_RUN_TIMEOUT");
    expect(called).toBe(0);
    expect(created[0]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("the per-case deadline is clipped to the remaining run time", async () => {
    let clock = 0;
    const signals: AbortSignal[] = [];
    const slow = hanging(signals);
    const { createClient } = fakeFactory([
      {
        // 10 ms of run left when the case starts: its 60 s deadline must not apply.
        onList: () => {
          clock = 990;
        },
        tools: {
          slow: (input, ctx) => {
            clock = 1_000; // the run is out of time once this case ends
            return slow(input, ctx);
          },
        },
      },
    ]);
    const started = Date.now();
    const code = await codeOf(
      runEvalSession(
        source([exactCase("slow", "slow", "x"), exactCase("next", "slow", "y")]),
        deps(createClient, { caseTimeoutMs: 60_000, runTimeoutMs: 1_000, now: () => clock }),
      ),
    );
    expect(code).toBe("ERR_EVAL_RUN_TIMEOUT");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(stageEntries()).toEqual([]);
  });

  test("a LAST case cut short by the run deadline ⇒ ERR_EVAL_RUN_TIMEOUT, not a score", async () => {
    const signals: AbortSignal[] = [];
    const { createClient, created } = fakeFactory([{ tools: { slow: hanging(signals) } }]);
    const code = await codeOf(
      runEvalSession(
        source([exactCase("slow", "slow", "x")]),
        deps(createClient, { caseTimeoutMs: 60_000, runTimeoutMs: 30 }),
      ),
    );
    expect(code).toBe("ERR_EVAL_RUN_TIMEOUT");
    expect(signals[0]?.aborted).toBe(true);
    expect(created[0]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("the binding limit is decided BEFORE the call: a run-bound cut is a run timeout", async () => {
    // The fake clock never moves during the call, so a check made AFTER the timer fires would still
    // see 10 ms left and score the cut as the extension's case timeout.
    let clock = 0;
    const { createClient } = fakeFactory([
      {
        tools: { slow: hanging([]) },
        onList: () => {
          clock = 990; // 10 ms of run left; the 60 s case timeout cannot be the binding limit
        },
      },
    ]);
    const code = await codeOf(
      runEvalSession(
        source([exactCase("slow", "slow", "x")]),
        deps(createClient, { caseTimeoutMs: 60_000, runTimeoutMs: 1_000, now: () => clock }),
      ),
    );
    expect(code).toBe("ERR_EVAL_RUN_TIMEOUT");
    expect(stageEntries()).toEqual([]);
  });

  test("a stage the kill could not remove (a child still held it) is removed when the run closes", async () => {
    const throwsAsync: ToolImpl = async () => {
      throw new Error("transport closed");
    };
    const base = fakeFactory([{ tools: { throwsAsync } }, { tools: { echo } }]);
    let firstStage = "";
    const createClient: EvalRuntimeDeps["createClient"] = (id, servers) => {
      const cwd = Object.values(servers)[0]?.env[SANDBOX_CWD_ENV] ?? "";
      if (base.created.length === 0) firstStage = cwd;
      // The respawn comes after the kill tried to remove the first stage: put it back, as a
      // removal that failed on a file the dead child still held leaves it.
      else mkdirSync(join(firstStage, "held"), { recursive: true });
      return base.createClient(id, servers);
    };
    const report = await runEvalSession(
      source([exactCase("a", "throwsAsync", "x"), exactCase("b", "echo", "y")]),
      deps(createClient),
    );
    expect(report.results.map((r) => r.reason)).toEqual(["crash", null]);
    expect(firstStage).not.toBe("");
    expect(base.created).toHaveLength(2);
    expect(existsSync(firstStage)).toBe(false);
    expect(stageEntries()).toEqual([]);
  });

  test("a case slower than the CASE timeout (run time left) is the extension's timeout", async () => {
    const { createClient } = fakeFactory([{ tools: { slow: hanging([]) } }]);
    const report = await runEvalSession(
      source([exactCase("slow", "slow", "x")]),
      deps(createClient, { caseTimeoutMs: 15, runTimeoutMs: 60_000 }),
    );
    expect(report.results.map((r) => [r.suite, r.case, r.reason])).toEqual([
      ["evals/basic.eval.json", "slow", "timeout"],
    ]);
    expect(report.score).toBe(0);
  });

  test("a listing that never answers is bounded by the run deadline", async () => {
    const { createClient, created } = fakeFactory([{ listHangs: true }]);
    const code = await codeOf(
      runEvalSession(
        source([exactCase("a", "echo", "x")]),
        deps(createClient, { runTimeoutMs: 20 }),
      ),
    );
    expect(code).toBe("ERR_EVAL_RUN_TIMEOUT");
    expect(created[0]?.disconnects).toBe(1);
    expect(stageEntries()).toEqual([]);
  });

  test("a run first sweeps eval stages an earlier run left over an hour ago", async () => {
    const stale = join(fixture.sandboxDir, EXTENSION_STAGE_DIR_NAME, "eval-left-behind");
    mkdirSync(stale, { recursive: true });
    const t = (Date.now() - EVAL_STAGE_STALE_MS - 60_000) / 1000;
    utimesSync(stale, t, t);
    const { createClient } = fakeFactory([{ tools: { echo } }]);
    await runEvalSession(source([exactCase("a", "echo", "hi")]), deps(createClient));
    expect(stageEntries()).toEqual([]);
  });

  test("a source with no cases ⇒ ERR_EVAL_NO_SUITES (never a score of 0)", async () => {
    const { createClient, created } = fakeFactory([{ tools: { echo } }]);
    const code = await codeOf(runEvalSession(source([]), deps(createClient)));
    expect(code).toBe("ERR_EVAL_NO_SUITES");
    expect(created).toHaveLength(0); // nothing staged or spawned for nothing
    expect(existsSync(join(fixture.sandboxDir, EXTENSION_STAGE_DIR_NAME))).toBe(false);
  });
});
