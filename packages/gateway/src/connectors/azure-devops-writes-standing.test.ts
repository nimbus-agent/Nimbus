/** Azure DevOps ticket changes that a standing rule approves, with nobody there to ask. */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { WriteWorkflowStep } from "../automation/workflow-steps.ts";
import { buildWriteActions } from "../automation/workflow-write-step.ts";
import { buildUnattendedWorkflowWriteExecutor } from "../engine/run-ask.ts";
import type { PlannedAction } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  createRule,
  freshDb,
  NOW,
  seedWorkflow,
} from "./connector-writes/standing-fixtures.test-helpers.ts";
import { AZURE_ENV, fakeTickets } from "./testing/azure-devops-writes.test-helpers.ts";
import { installedTools } from "./testing/connector-write-harness.test-helpers.ts";

let db: Database;
let azure: ReturnType<typeof fakeTickets>;
let restore: () => void;

beforeEach(() => {
  Object.assign(process.env, AZURE_ENV);
  azure = fakeTickets();
  const spy = spyOn(globalThis, "fetch").mockImplementation(azure.fetch as typeof fetch);
  restore = () => spy.mockRestore();
  db = freshDb();
  LocalIndex.ensureSchema(db);
});
afterEach(() => {
  restore();
  db.close();
  for (const key of Object.keys(AZURE_ENV)) delete process.env[key];
});

function knowBo(): void {
  db.run(
    "INSERT INTO person (id, canonical_email, azure_devops_id) VALUES ('p', 'bo@example.com', 'g')",
  );
}

/** Runs the scheduled assignment; `afterRead` happens between the gateway's read and the change. */
async function assignOnSchedule(afterRead: () => void = () => {}) {
  const input = { ticketId: { const: 7 }, assignee: { const: "bo@example.com" } };
  const step = { kind: "write", label: "hand", tool: "azure_devops_ticket_assign", input } as const;
  const wf = seedWorkflow(db, [step], "hand-over");
  createRule(db, { workflow: "hand-over", step: "hand" });
  const [action] = buildWriteActions(wf.steps[0] as WriteWorkflowStep, {
    workflowId: wf.id,
    workflowSha256: wf.sha,
    stepIndex: 0,
    runId: "run-1",
    trigger: "schedule",
    queries: new Map(),
  });
  const tools = await installedTools("azure-devops");
  const executor = buildUnattendedWorkflowWriteExecutor({
    localIndex: new LocalIndex(db),
    dispatcher: {
      dispatch: async (a) => {
        const reply = await tools.dispatch(a);
        if (a.type.endsWith(".before.read")) afterRead();
        return reply;
      },
    },
    egressSink: { append: () => {} },
    getTribalKbConfig: () => undefined,
    enforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>(), chatops: [] }) as never,
    standingNow: () => NOW,
  });
  return executor.execute(action as PlannedAction);
}

const audited = () =>
  db
    .query(
      "SELECT hitl_status AS s FROM audit_log WHERE action_type = 'azure_devops.ticket.assign'",
    )
    .all();

test("a ticket is assigned to somebody known from Azure DevOps, at the revision that was read", async () => {
  knowBo();
  expect((await assignOnSchedule()).status).toBe("ok");
  expect(audited()).toEqual([{ s: "standing_approved" }]);
  expect(azure.state.changes[0]?.body).toContainEqual({ op: "test", path: "/rev", value: 8 });
  expect(azure.state.assignee?.["uniqueName"]).toBe("bo@example.com");
});

test("somebody unknown is not assigned, rule or no rule", async () => {
  const before = azure.state.assignee;
  expect(await assignOnSchedule()).toMatchObject({ status: "rejected" });
  expect(azure.state.assignee).toEqual(before);
  expect(azure.state.changes).toEqual([]);
});

test("a ticket that changed in between stays as it is", async () => {
  knowBo();
  const change = assignOnSchedule(() => {
    azure.state.revision = 9;
  });
  await expect(change).rejects.toThrow("nothing was changed");
  expect(azure.state.assignee?.["uniqueName"]).toBe("ada@example.com");
});
