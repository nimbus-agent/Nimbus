/** monday.com writes a standing rule approves: the second read holds with nobody there to ask. */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { WriteWorkflowStep } from "../automation/workflow-steps.ts";
import { buildWriteActions } from "../automation/workflow-write-step.ts";
import { PINNED_CHANGED_REFUSAL } from "../engine/pinned-state.ts";
import { buildUnattendedWorkflowWriteExecutor } from "../engine/run-ask.ts";
import type { PlannedAction } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  createRule,
  freshDb,
  NOW,
  seedWorkflow,
} from "./connector-writes/standing-fixtures.test-helpers.ts";
import { installedTools } from "./testing/connector-write-harness.test-helpers.ts";
import { fakeMonday } from "./testing/monday-writes.test-helpers.ts";

const TOKEN = "MONDAY_API_TOKEN";
const held = process.env[TOKEN];
let db: Database;
let monday: ReturnType<typeof fakeMonday>;
let restore: () => void;

beforeEach(() => {
  process.env[TOKEN] = "invented-token";
  monday = fakeMonday();
  const spy = spyOn(globalThis, "fetch").mockImplementation(monday.fetch as typeof fetch);
  restore = () => spy.mockRestore();
  db = freshDb();
  LocalIndex.ensureSchema(db);
});
afterEach(() => {
  restore();
  db.close();
  if (held === undefined) delete process.env[TOKEN];
  else process.env[TOKEN] = held;
});

function scheduledAction(): PlannedAction {
  const wf = seedWorkflow(
    db,
    [
      {
        kind: "write",
        label: "finish",
        tool: "monday_item_status_set",
        input: { itemId: { const: "555" }, columnId: { const: "status" }, labelId: { const: 1 } },
      },
    ],
    "close-items",
  );
  createRule(db, { workflow: "close-items", step: "finish" });
  const [action] = buildWriteActions(wf.steps[0] as WriteWorkflowStep, {
    workflowId: wf.id,
    workflowSha256: wf.sha,
    stepIndex: 0,
    runId: "run-1",
    trigger: "schedule",
    queries: new Map(),
  });
  return action as PlannedAction;
}

/** Runs the scheduled write; `afterFirstRead` changes the item before the gateway reads it again. */
async function run(afterFirstRead: () => void) {
  const action = scheduledAction();
  const tools = await installedTools("monday");
  let reads = 0;
  const executor = buildUnattendedWorkflowWriteExecutor({
    localIndex: new LocalIndex(db),
    dispatcher: {
      dispatch: async (a) => {
        const reply = await tools.dispatch(a);
        if (a.type !== action.type) {
          reads += 1;
          if (reads === 1) afterFirstRead();
        }
        return reply;
      },
    },
    egressSink: { append: () => {} },
    getTribalKbConfig: () => undefined,
    enforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>(), chatops: [] }) as never,
    standingNow: () => NOW,
  });
  const out = await executor.execute(action);
  const { status } = db
    .query("SELECT hitl_status AS status FROM audit_log WHERE action_type = ? ORDER BY id DESC")
    .get(action.type) as { status: string };
  return { out, reads, status };
}

test("an unchanged item is written under the rule", async () => {
  const { out, reads, status } = await run(() => {});
  expect(out.status).toBe("ok");
  expect(reads).toBe(2);
  expect(status).toBe("standing_approved");
  expect(monday.state.mutations).toHaveLength(1);
});

test("an item that changed between the two reads is not written, rule or no rule", async () => {
  const { out, status } = await run(() => {
    monday.state.status = 1;
  });
  expect(out).toMatchObject({ status: "rejected", reason: PINNED_CHANGED_REFUSAL });
  expect(status).toBe("rejected");
  expect(monday.state.mutations).toEqual([]);
});
