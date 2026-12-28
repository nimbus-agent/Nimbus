import { describe, expect, test } from "bun:test";
import {
  createRule,
  NOW,
  seedWorkflow,
} from "../connectors/connector-writes/standing-fixtures.test-helpers.ts";
import type { WorkflowTrigger } from "../engine/types.ts";
import {
  archives,
  GT0,
  guardedSteps,
  QUERY,
  type RunOpts,
  setupWorkflowRunnerGuardsTests,
} from "./testing/workflow-runner-guards.test-helpers.ts";
import { type BlockedRunInfo, runWorkflowExecution } from "./workflow-runner.ts";
import { listScheduleView } from "./workflow-schedule-view.ts";

const fixture = setupWorkflowRunnerGuardsTests();
const { seedThreads, clearThreads, harness, stepRows, auditOf } = fixture;

type Harness = ReturnType<typeof harness>;

function run(h: Harness, opts: RunOpts = {}) {
  const { trigger: given, ...rest } = opts;
  const trigger = "trigger" in opts ? given : ("owner_cli" as WorkflowTrigger);
  return runWorkflowExecution({
    db: fixture.db,
    writeExecutor: h.attended,
    ...(trigger !== undefined && { trigger }),
    workflowName: "weekly-mail-clean",
    triggeredBy: "owner-cli",
    dryRun: false,
    stream: false,
    sendChunk: () => {},
    ...rest,
  });
}
const scheduled = (h: Harness, blocked: BlockedRunInfo[] = []) =>
  run(h, {
    writeExecutor: h.unattended,
    trigger: "schedule",
    triggeredBy: "scheduler",
    onBlocked: (b) => blocked.push(b),
  });

describe("standing rules and guards", () => {
  const rows = (): number =>
    (
      fixture.db
        .query("SELECT COUNT(*) AS n FROM audit_log WHERE hitl_status = 'standing_approved'")
        .get() as { n: number }
    ).n;
  const fires = (): number =>
    (fixture.db.query("SELECT COUNT(*) AS n FROM standing_rule_fire").get() as { n: number }).n;

  test("guard false on a rule-covered write: no fire, no standing_approved row, nothing dispatched or asked", async () => {
    seedWorkflow(fixture.db, guardedSteps(GT0));
    createRule(fixture.db, {}, { now: Date.now() - 1000 });
    const h = harness();
    const out = await scheduled(h);
    expect(out.status).toBe("done");
    expect(out.stepResults[1]?.status).toBe("not_taken");
    expect(fires()).toBe(0);
    expect(rows()).toBe(0);
    expect(h.dispatched).toHaveLength(0);
    expect(h.asked).toHaveLength(0);
    expect(h.egress).toHaveLength(0);
  });

  test("guard true on a rule-covered write: it fires under the rule and the row carries the observed counts", async () => {
    seedThreads(["t1", "t2"]);
    seedWorkflow(fixture.db, guardedSteps(GT0));
    createRule(fixture.db, {}, { now: Date.now() - 1000 });
    const h = harness();
    const blocked: BlockedRunInfo[] = [];
    const out = await scheduled(h, blocked);
    expect(out.status).toBe("done");
    expect(archives(h.dispatched)).toHaveLength(2);
    expect(rows()).toBe(2);
    expect(fires()).toBe(2);
    expect(h.asked).toHaveLength(0);
    const [row] = auditOf("gmail.thread.archive");
    expect(row?.hitl_status).toBe("standing_approved");
    expect(row?.action_json).toContain('"observed":2');
  });

  test("a one-byte edit of the guard changes the hash: the old rule no longer matches and an unattended run blocks", async () => {
    seedThreads(["t1"]);
    seedWorkflow(fixture.db, guardedSteps(GT0));
    createRule(fixture.db, {}, { now: Date.now() - 1000 });
    seedWorkflow(fixture.db, guardedSteps({ count: "old-read-mail", gt: 1 }), "weekly-mail-clean");
    seedThreads(["t2", "t3"]);
    const h = harness();
    const blocked: BlockedRunInfo[] = [];
    const out = await scheduled(h, blocked);
    expect(out.status).toBe("blocked_on_approval");
    expect(archives(h.dispatched)).toHaveLength(0);
    expect(blocked).toHaveLength(1);
    expect(fires()).toBe(0);
  });

  test("an absence guard that holds on an unattended run blocks (no rule can exist) and dispatches nothing", async () => {
    seedWorkflow(fixture.db, [
      QUERY,
      {
        kind: "write",
        label: "all-clear",
        when: { count: "old-read-mail", eq: 0 },
        tool: "gmail_thread_archive",
        input: { threadId: { const: "fixed-1" } },
      },
    ]);
    const h = harness();
    const blocked: BlockedRunInfo[] = [];
    // Even a rule over the same step cannot be made: see standing-rule-derive tests.
    const out = await scheduled(h, blocked);
    expect(out.status).toBe("blocked_on_approval");
    expect(archives(h.dispatched)).toHaveLength(0);
    expect(blocked).toHaveLength(1);
  });
});

describe("resuming a blocked run whose guard changed", () => {
  const LATER = {
    kind: "write",
    label: "fixed",
    tool: "gmail_thread_archive",
    input: { threadId: { const: "fixed-1" } },
  };

  async function blockThenResume(mutate: () => void) {
    seedThreads(["t1"]);
    const wf = seedWorkflow(fixture.db, guardedSteps(GT0, [LATER]));
    const h = harness();
    const first = await scheduled(h);
    expect(first.status).toBe("blocked_on_approval");
    mutate();
    const second = await run(h, {
      resume: { runId: first.runId, blockedStep: 1, expectedSha256: wf.sha },
    });
    return { h, first, second };
  }

  test("guard no longer holds: the resumed run stops, runs nothing, asks nothing, and ends condition_lapsed", async () => {
    const { h, first, second } = await blockThenResume(clearThreads);
    expect(second.status).toBe("condition_lapsed");
    expect(second.resumedFrom).toBe(first.runId);
    expect(second.stepResults.map((s) => s.status)).toEqual([
      "done",
      "not_taken",
      "condition_lapsed",
    ]);
    expect(second.stepResults.at(-1)?.output).toContain("the condition no longer holds");
    expect(second.stepResults.at(-1)?.output).toContain("steps after it were not run");
    expect(h.dispatched.filter((a) => a.type === "gmail.thread.archive")).toHaveLength(0);
    expect(h.asked).toHaveLength(0);
    // No later step ran and none has a row: only the re-run query and the lapsed step.
    expect(stepRows(second.runId).map((r) => r.step_index)).toEqual([0, 1]);
    const runs = fixture.db.query("SELECT id, status, error_msg FROM workflow_run").all() as Array<{
      id: string;
      status: string;
      error_msg: string | null;
    }>;
    const byId = Object.fromEntries(runs.map((r) => [r.id, r]));
    expect(byId[first.runId]?.status).toBe("abandoned");
    expect(byId[second.runId]?.status).toBe("condition_lapsed");
    expect(byId[second.runId]?.error_msg).toContain("the condition no longer holds");
    expect(
      auditOf("workflow.run.completed").some((a) => a.action_json.includes("condition_lapsed")),
    ).toBe(true);
    // The lapsed run is not a blocked run: the schedule view shows it and the scheduler's lookup ignores it.
    fixture.db.run("UPDATE workflow SET schedule = '0 6 * * *', schedule_tz = 'UTC'");
    const [view] = listScheduleView(fixture.db);
    expect(view?.lastRunStatus).toBe("condition_lapsed");
    expect(view?.blockedRunId).toBeNull();
  });

  test("guard still holds: the owner is asked, and later steps evaluate their own guards", async () => {
    const { h, second } = await blockThenResume(() => seedThreads(["t2"]));
    expect(second.status).toBe("done");
    expect(h.asked.length).toBeGreaterThan(0);
    expect(archives(h.dispatched).length).toBeGreaterThanOrEqual(2);
  });

  test("a guard edit after blocking is refused as a changed workflow", async () => {
    seedThreads(["t1"]);
    const wf = seedWorkflow(fixture.db, guardedSteps(GT0));
    const h = harness();
    const first = await scheduled(h);
    seedWorkflow(fixture.db, guardedSteps({ count: "old-read-mail", gt: 1 }));
    await expect(
      run(h, { resume: { runId: first.runId, blockedStep: 1, expectedSha256: wf.sha } }),
    ).rejects.toThrow("ERR_WORKFLOW_CHANGED");
  });
});

void NOW;
