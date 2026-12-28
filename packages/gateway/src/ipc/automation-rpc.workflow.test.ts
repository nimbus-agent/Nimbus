import { describe, expect, test } from "bun:test";
import { dispatchAutomationRpc } from "./automation-rpc.ts";
import { seededDb } from "./testing/index-db.test-helpers.ts";

describe("workflow.listRuns", () => {
  test("returns last N runs newest-first", async () => {
    const db = seededDb();
    db.run(
      `INSERT INTO workflow (id, name, description, steps_json, created_at, updated_at)
       VALUES ('wf1', 'alpha', NULL, '[]', 0, 0)`,
    );
    db.run(
      `INSERT INTO workflow_run (id, workflow_id, triggered_by, status, started_at, finished_at, error_msg, dry_run, params_override_json)
       VALUES ('r1', 'wf1', 'user', 'done', 10, 20, NULL, 0, NULL),
              ('r2', 'wf1', 'user', 'done', 30, 40, NULL, 0, NULL)`,
    );
    const out = await dispatchAutomationRpc({
      method: "workflow.listRuns",
      params: { workflowName: "alpha", limit: 5 },
      db,
    });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    const value = out.value as { runs: Array<{ id: string }> };
    expect(value.runs).toHaveLength(2);
    expect(value.runs[0]?.id).toBe("r2");
  });
});

describe("workflow.list / save / delete", () => {
  test("list returns empty array initially", async () => {
    const db = seededDb();
    const out = await dispatchAutomationRpc({ method: "workflow.list", params: {}, db });
    expect(out.kind).toBe("hit");
    if (out.kind !== "hit") return;
    expect((out.value as { workflows: unknown[] }).workflows).toEqual([]);
  });

  test("save upserts a workflow (insert + update)", async () => {
    const db = seededDb();
    const ins = await dispatchAutomationRpc({
      method: "workflow.save",
      params: { name: "wf", stepsJson: "[]" },
      db,
    });
    expect(ins.kind).toBe("hit");
    const id1 = (ins as { value: { id: string } }).value.id;
    expect(typeof id1).toBe("string");

    const upd = await dispatchAutomationRpc({
      method: "workflow.save",
      params: { name: "wf", description: "v2", stepsJson: "[1]" },
      db,
    });
    const id2 = (upd as { value: { id: string } }).value.id;
    expect(id2).toBe(id1);
    const row = db.query("SELECT description, steps_json FROM workflow WHERE id = ?").get(id1) as {
      description: string | null;
      steps_json: string;
    };
    expect(row.description).toBe("v2");
    expect(row.steps_json).toBe("[1]");
  });

  test("save validates a query or write step (SA2) with -32602, and stores nothing", async () => {
    const db = seededDb();
    const bad = JSON.stringify([
      { kind: "write", tool: "github_pr_merge", input: { x: { const: 1 } } },
    ]);
    await expect(
      dispatchAutomationRpc({
        method: "workflow.save",
        params: { name: "wf-bad", stepsJson: bad },
        db,
      }),
    ).rejects.toMatchObject({ rpcCode: -32602, message: expect.stringContaining("wave 4") });
    expect(db.query("SELECT COUNT(*) AS n FROM workflow").get()).toEqual({ n: 0 });
  });

  test("save stores a valid query and write workflow; run-only and legacy JSON save as before", async () => {
    const db = seededDb();
    const good = JSON.stringify([
      {
        kind: "query",
        label: "q",
        query: { service: "gmail", type: "email", select: "metadata.threadId", limit: 5 },
      },
      {
        kind: "write",
        tool: "gmail_thread_archive",
        input: { threadId: { from: "q", column: "metadata.threadId" } },
      },
    ]);
    for (const [name, stepsJson] of [
      ["wf-good", good],
      ["wf-run", JSON.stringify([{ run: "hi" }])],
      ["wf-legacy-bad", "not json"],
    ] as const) {
      const out = await dispatchAutomationRpc({
        method: "workflow.save",
        params: { name, stepsJson },
        db,
      });
      expect(out.kind).toBe("hit");
    }
    expect(db.query("SELECT COUNT(*) AS n FROM workflow").get()).toEqual({ n: 3 });
  });

  test("save with non-string description stores null", async () => {
    const db = seededDb();
    const ins = await dispatchAutomationRpc({
      method: "workflow.save",
      params: { name: "wf", stepsJson: "[]" },
      db,
    });
    const id = (ins as { value: { id: string } }).value.id;
    const row = db.query("SELECT description FROM workflow WHERE id = ?").get(id) as {
      description: string | null;
    };
    expect(row.description).toBeNull();
  });

  test("delete returns ok:true on hit, ok:false on miss", async () => {
    const db = seededDb();
    await dispatchAutomationRpc({
      method: "workflow.save",
      params: { name: "wf", stepsJson: "[]" },
      db,
    });
    const hit = await dispatchAutomationRpc({
      method: "workflow.delete",
      params: { name: "wf" },
      db,
    });
    expect((hit as { value: { ok: boolean } }).value.ok).toBe(true);

    const miss = await dispatchAutomationRpc({
      method: "workflow.delete",
      params: { name: "nope" },
      db,
    });
    expect((miss as { value: { ok: boolean } }).value.ok).toBe(false);
  });
});
