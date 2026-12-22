// Workflow conditionals (`when`): the runner decides a guard BEFORE anything is built. Real runner,
// real executors, real index, real rules; a not-taken step never reaches the model, the executor,
// the standing-rule check or the learner. Covers dry-run evaluation and the resume stop.
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Agent } from "@mastra/core/agent";

import {
  NOW,
  seedWorkflow,
} from "../connectors/connector-writes/standing-fixtures.test-helpers.ts";
import type { WorkflowTrigger } from "../engine/types.ts";
import { listSuggestions } from "../standing/standing-suggestion-store.ts";
import { runDeclaredQuery } from "./declared-query.ts";
import {
  archives,
  DAY,
  FROM,
  GT0,
  guardedSteps,
  QUERY,
  type RunOpts,
  setupWorkflowRunnerGuardsTests,
} from "./testing/workflow-runner-guards.test-helpers.ts";
import { runWorkflowExecution } from "./workflow-runner.ts";
import type { DeclaredQuery } from "./workflow-steps.ts";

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

describe("a guarded write", () => {
  test("guard true: the write runs and carries the observed counts in its audit provenance", async () => {
    seedThreads(["t1", "t2"]);
    seedWorkflow(fixture.db, guardedSteps(GT0));
    const h = harness();
    const out = await run(h);
    expect(out.status).toBe("done");
    expect(archives(h.dispatched)).toHaveLength(2);
    const [row] = auditOf("gmail.thread.archive");
    expect(row?.action_json).toContain(
      '"guard":[{"query":0,"op":"gt","value":0,"observed":2,"capped":false}]',
    );
    expect(row?.action_json).not.toContain("fieldSources");
  });

  test("guard false: nothing is built, asked, audited or sent; the step is not_taken and the run is done", async () => {
    seedWorkflow(fixture.db, guardedSteps(GT0));
    const h = harness();
    const out = await run(h);
    expect(out.status).toBe("done");
    expect(out.stepResults.map((s) => s.status)).toEqual(["done", "not_taken"]);
    expect(out.stepResults[1]?.guard).toBe("count(old-read-mail) > 0");
    expect(out.stepResults[1]?.output).toContain("selected 0");
    expect(archives(h.dispatched)).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
    expect(h.asked).toHaveLength(0);
    expect(h.egress).toHaveLength(0);
    expect(auditOf("gmail.thread.archive")).toHaveLength(0);
    const rows = stepRows(out.runId);
    expect(rows.map((r) => [r.step_index, r.status])).toEqual([
      [0, "done"],
      [1, "not_taken"],
    ]);
    expect(JSON.parse(rows[1]?.result_json ?? "{}")).toEqual({
      guard: "count(old-read-mail) > 0",
      observed: [{ query: "old-read-mail", count: 0, capped: false, holds: false }],
    });
    const [completed] = auditOf("workflow.run.completed");
    expect(completed?.action_json).toContain('"stepsNotTaken":1');
    expect(completed?.action_json).toContain('"status":"done"');
  });

  test("a run in which every guarded step is not taken is still done; later steps still run; indexes are contiguous", async () => {
    seedWorkflow(
      fixture.db,
      guardedSteps(GT0, [
        {
          kind: "write",
          label: "fixed",
          tool: "gmail_thread_archive",
          input: { threadId: { const: "fixed-1" } },
        },
      ]),
    );
    const h = harness();
    const out = await run(h);
    expect(out.status).toBe("done");
    expect(out.stepResults.map((s) => s.status)).toEqual(["done", "not_taken", "done"]);
    expect(archives(h.dispatched)).toHaveLength(1);
    expect(stepRows(out.runId).map((r) => r.step_index)).toEqual([0, 1, 2]);
  });

  test("a guard with a list: every comparison must hold; each failing one alone makes the step not_taken", async () => {
    seedThreads(["t1", "t2", "t3"]);
    const all = [
      { count: "old-read-mail", gt: 0 },
      { count: "old-read-mail", gte: 3 },
      { count: "old-read-mail", lt: 9 },
      { count: "old-read-mail", ne: 7 },
    ];
    seedWorkflow(fixture.db, guardedSteps(all));
    const h = harness();
    expect((await run(h)).stepResults[1]?.status).toBe("done");
    const broken: unknown[][] = [
      [{ ...all[0], gt: 5 }, all[1], all[2], all[3]],
      [all[0], { count: "old-read-mail", gte: 4 }, all[2], all[3]],
      [all[0], all[1], { count: "old-read-mail", lt: 3 }, all[3]],
      [all[0], all[1], all[2], { count: "old-read-mail", ne: 3 }],
    ];
    for (const when of broken) {
      seedWorkflow(fixture.db, guardedSteps(when));
      const before = archives(h.dispatched).length;
      const out = await run(h);
      expect(out.stepResults[1]?.status).toBe("not_taken");
      expect(archives(h.dispatched)).toHaveLength(before);
    }
  });

  test("a capped query: gt holds on its lower bound, ne 0 holds, eq and lt do not; the record says capped", async () => {
    // 5 rows share one thread id: distinct leaves 1 value, but the query hit its limit of 5.
    for (let i = 0; i < 5; i++) {
      fixture.db
        .query(
          `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
         VALUES (?, 'gmail', 'email', ?, 't', ?, ?, ?)`,
        )
        .run(
          `gmail:m${String(i)}`,
          `m${String(i)}`,
          Date.now() - 90 * DAY,
          JSON.stringify({ threadId: "same", labelIds: [] }),
          Date.now(),
        );
    }
    const q = { ...QUERY, query: { ...QUERY.query, limit: 5 } };
    const withGuard = (when: unknown) => [
      q,
      { kind: "write", label: "archive", when, tool: "gmail_thread_archive", input: FROM },
    ];
    const h = harness();
    const outcome = async (when: unknown) => {
      seedWorkflow(fixture.db, withGuard(when));
      const out = await run(h);
      return out.stepResults[1];
    };
    expect((await outcome({ count: "old-read-mail", gt: 0 }))?.status).toBe("done");
    expect((await outcome({ count: "old-read-mail", ne: 0 }))?.status).toBe("done");
    for (const when of [
      { count: "old-read-mail", eq: 1 },
      { count: "old-read-mail", lt: 4 },
      { count: "old-read-mail", lte: 4 },
      { count: "old-read-mail", ne: 3 },
    ]) {
      const step = await outcome(when);
      expect(step?.status).toBe("not_taken");
      expect(step?.output).toContain("capped");
    }
  });

  test("an uncapped query with fewer rows than its limit evaluates every operator exactly", async () => {
    seedThreads(["t1"]);
    const h = harness();
    for (const [when, expected] of [
      [{ count: "old-read-mail", eq: 1 }, "done"],
      [{ count: "old-read-mail", lt: 2 }, "done"],
      [{ count: "old-read-mail", ne: 3 }, "done"],
      [{ count: "old-read-mail", eq: 2 }, "not_taken"],
    ] as const) {
      seedWorkflow(fixture.db, guardedSteps(when));
      expect((await run(h)).stepResults[1]?.status).toBe(expected);
    }
  });
});

describe("a guarded model (run) step", () => {
  const steps = (when: unknown) => [QUERY, { kind: "run", label: "say", run: "say hi", when }];

  test("guard false: the model is never invoked and no chunk is sent; guard true: once", async () => {
    let calls = 0;
    const chunks: string[] = [];
    const base = {
      agent: {} as Agent,
      stream: true,
      sendChunk: (t: string) => chunks.push(t),
      conversationalRunner: async () => {
        calls++;
        return { reply: "hi" };
      },
    };
    seedWorkflow(fixture.db, steps({ count: "old-read-mail", gt: 0 }));
    const off = await run(harness(), base);
    expect(off.stepResults[1]?.status).toBe("not_taken");
    expect(calls).toBe(0);
    expect(chunks).toEqual([]);
    seedThreads(["t1"]);
    const on = await run(harness(), base);
    expect(on.stepResults[1]?.status).toBe("done");
    expect(calls).toBe(1);
  });
});

describe("approval learning", () => {
  const learning = (enabled: { n: number }) => ({
    enabled: () => {
      enabled.n++;
      return true;
    },
    suggestAfter: () => 2,
  });

  test("a not-taken step never reaches the learner; a taken, hand-approved one counts", async () => {
    const wf = seedWorkflow(fixture.db, guardedSteps(GT0));
    const h = harness();
    const calls = { n: 0 };
    await run(h, { learning: learning(calls) });
    expect(calls.n).toBe(0);
    seedThreads(["t1"]);
    await run(h, { learning: learning(calls) });
    expect(calls.n).toBeGreaterThan(0);
    expect(wf.id).toBeDefined();
  });

  test("a not-taken run neither counts nor resets the streak", async () => {
    seedWorkflow(fixture.db, guardedSteps(GT0));
    const h = harness();
    const cfg = learning({ n: 0 });
    seedThreads(["t1"]);
    await run(h, { learning: cfg });
    clearThreads();
    await run(h, { learning: cfg }); // guard false: not counted, not reset
    seedThreads(["t2"]);
    await run(h, { learning: cfg });
    expect(listSuggestions(fixture.db, "open")).toHaveLength(1); // two counted runs reached suggest_after = 2
  });

  test("an absence-satisfiable step earns no streak and no suggestion however many hand approvals", async () => {
    seedWorkflow(fixture.db, guardedSteps({ count: "old-read-mail", lte: 5 }));
    const h = harness();
    const cfg = learning({ n: 0 });
    for (const t of ["a", "b", "c", "d"]) {
      seedThreads([t]);
      expect((await run(h, { learning: cfg })).status).toBe("done");
    }
    expect(listSuggestions(fixture.db, "open")).toHaveLength(0);
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM standing_streak").get()).toEqual({ n: 0 });
  });
});

describe("dry run", () => {
  const dry = (h: Harness, extra: RunOpts = {}) => run(h, { dryRun: true, ...extra });

  test("a CLI-declared caller gets evaluation lines and the queries run; nothing is written to the index", async () => {
    seedThreads(["t1", "t2"]);
    seedWorkflow(
      fixture.db,
      guardedSteps(GT0, [
        { kind: "run", label: "none", run: "x", when: { count: "old-read-mail", eq: 0 } },
      ]),
    );
    const before = fixture.db.query("SELECT COUNT(*) AS n FROM item").get();
    const out = await dry(harness());
    expect(out.status).toBe("preview");
    expect(out.stepResults[1]?.guard).toBe("count(old-read-mail) > 0");
    expect(out.stepResults[1]?.evaluation).toContain("would run (selects 2;");
    expect(out.stepResults[1]?.evaluation).toContain("as of now");
    expect(out.stepResults[2]?.evaluation).toContain("would not run (selects 2;");
    expect(fixture.db.query("SELECT COUNT(*) AS n FROM item").get()).toEqual(before);
    expect(out.stepResults[1]?.hitlActions).toEqual(["gmail.thread.archive"]);
  });

  test("a caller with no declared owner kind gets the guard text and no count; no query runs", async () => {
    seedThreads(["t1"]);
    seedWorkflow(fixture.db, guardedSteps(GT0));
    let queries = 0;
    const queryRunner = (d: Database, q: DeclaredQuery) => {
      queries++;
      return runDeclaredQuery(d, q);
    };
    const none = await dry(harness(), { trigger: undefined, queryRunner });
    expect(none.stepResults[1]?.guard).toBe("count(old-read-mail) > 0");
    expect(none.stepResults[1]?.evaluation).toContain("not evaluated");
    expect(queries).toBe(0);
    await dry(harness(), { trigger: "owner_ui", queryRunner });
    expect(queries).toBe(1); // a query is read once however many guards name it
  });

  test("a failing query reports cannot tell and the preview still succeeds", async () => {
    seedWorkflow(fixture.db, guardedSteps(GT0));
    const out = await dry(harness(), {
      queryRunner: () => {
        throw new Error("index unavailable");
      },
    });
    expect(out.status).toBe("preview");
    expect(out.stepResults[1]?.evaluation).toBe("cannot tell: index unavailable");
  });

  test("a capped query's failing comparison says it cannot be established", async () => {
    seedWorkflow(fixture.db, guardedSteps({ count: "old-read-mail", eq: 1 }));
    const out = await dry(harness(), {
      queryRunner: () => ({ values: ["a"], dropped: 0, rows: 200 }),
    });
    expect(out.stepResults[1]?.evaluation).toContain("cannot be established");
  });

  test("an unguarded step has no guard or evaluation fields", async () => {
    seedWorkflow(fixture.db, [
      QUERY,
      { kind: "write", label: "w", tool: "gmail_thread_archive", input: FROM },
    ]);
    const out = await dry(harness());
    expect(out.stepResults[1]).not.toHaveProperty("guard");
    expect(out.stepResults[1]).not.toHaveProperty("evaluation");
  });
});

void NOW;
