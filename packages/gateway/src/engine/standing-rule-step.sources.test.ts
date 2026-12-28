/** Step 5 of the standing-rule check (I55): which field sources count as accounted for. */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { standingRuleStep } from "./standing-rule-step.ts";
import type { PlannedAction, WorkflowProvenance } from "./types.ts";

type Sources = WorkflowProvenance["fieldSources"];

let db: Database;
beforeAll(() => {
  db = openMigratedMemoryDb();
});
afterAll(() => db.close());

function rowOf(toolId: string) {
  const row = CONNECTOR_WRITE_ROWS.find((r) => r.toolId === toolId);
  if (row === undefined) throw new Error(`no write row for ${toolId}`);
  return row;
}

/** True when the check got past step 5: the clock is read only once every field is accounted for. */
function accounted(toolId: string, input: Record<string, unknown>, fieldSources: Sources): boolean {
  let reached = false;
  const action: PlannedAction = {
    type: rowOf(toolId).actionType,
    payload: { mcpToolId: toolId, input },
    provenance: {
      kind: "owner_workflow",
      runId: "run-1",
      trigger: "schedule",
      workflowId: "wf",
      workflowSha256: "0".repeat(64),
      stepIndex: 0,
      fieldSources,
    },
  };
  const match = standingRuleStep(action, {
    deps: {
      db,
      policyAllows: () => true,
      refusal: () => undefined,
      now: () => {
        reached = true;
        return 0;
      },
    },
    rows: CONNECTOR_WRITE_ROWS,
    frozenHitl: true,
  });
  expect(match).toBeUndefined();
  return reached;
}

const slack = (source: unknown, field = "text"): boolean =>
  accounted("slack_message_post", { [field]: "x" }, { [field]: source } as Sources);
const draft = (source: unknown, field: string): boolean =>
  accounted("gmail_draft_create", { [field]: "x" }, { [field]: source } as Sources);

describe("standingRuleStep — field sources", () => {
  test("a constant and a declared query column are accounted", () => {
    expect(slack("constant")).toBe(true);
    expect(slack({ query: 0, column: "title" })).toBe(true);
  });

  test("a query source needs a non-negative whole query index and a column name", () => {
    expect(slack({ query: -1, column: "title" })).toBe(false);
    expect(slack({ query: 0.5, column: "title" })).toBe(false);
    expect(slack({ query: 0, column: "" })).toBe(false);
    expect(slack("something-else")).toBe(false);
  });

  test("a report part fills only the body or subject field its row names", () => {
    expect(slack({ report: 0, part: "body" })).toBe(true);
    expect(draft({ report: 0, part: "body" }, "body")).toBe(true);
    expect(draft({ report: 1, part: "subject" }, "subject")).toBe(true);
    expect(draft({ report: 0, part: "body" }, "subject")).toBe(false);
    expect(draft({ report: 0, part: "subject" }, "body")).toBe(false);
    expect(slack({ report: 0, part: "subject" })).toBe(false);
    expect(slack({ report: 0, part: "footer" })).toBe(false);
  });

  test("a report source needs a valid index, a part, and a row that takes reports", () => {
    expect(slack({ report: -1, part: "body" })).toBe(false);
    expect(slack({ report: 0.5, part: "body" })).toBe(false);
    expect(slack({ report: 0 })).toBe(false);
    expect(
      accounted("gmail_thread_archive", { threadId: "t" }, {
        threadId: { report: 0, part: "body" },
      } as Sources),
    ).toBe(false);
  });

  test("an input field with no source, or a source with no field, is not accounted", () => {
    expect(accounted("slack_message_post", { text: "x" }, { channel: "constant" })).toBe(false);
    expect(
      accounted("slack_message_post", { text: "x" }, { text: "constant", channel: "constant" }),
    ).toBe(false);
  });
});
