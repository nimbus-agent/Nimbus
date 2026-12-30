/** The chat model's door and an outside agent's both look the person up in the index they work on. */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { setupAgentDoorRuntimeTests } from "../testing/agent-door-runtime.test-helpers.ts";
import { BOUND, setupModelWriteSourceTests } from "../testing/model-write-source.test-helpers.ts";
import { AZURE_ASSIGNEE_REFUSAL } from "./azure-assignee.ts";

const DANA = { ticketId: 7, assignee: "dana@example.com" };

/** The doors' test index is of an older schema than the column with the Azure DevOps account. */
function knowDana(db: Database): void {
  db.run("ALTER TABLE person ADD COLUMN azure_devops_id TEXT");
  db.run("INSERT INTO person (id, canonical_email, azure_devops_id) VALUES ('p', ?, 'guid-1')", [
    DANA.assignee,
  ]);
}

describe("who may be assigned, through the doors", () => {
  const model = setupModelWriteSourceTests();
  const agent = setupAgentDoorRuntimeTests();

  test("the chat model: a stranger is refused and nothing runs; a known person is passed on", async () => {
    const door = await model.realDoor(() => BOUND);
    const assign = () => door.call("azure_devops__azure_devops_ticket_assign", DANA);
    expect(await assign()).toEqual({ refused: AZURE_ASSIGNEE_REFUSAL });
    expect(door.executed).toEqual([]);
    knowDana(model.db);
    expect(await assign()).toEqual({ sent: true });
  });

  test("an outside agent: the same", () => {
    agent.allow("azure_devops_ticket_assign");
    const refusal = () => agent.door().refusal("azure_devops.ticket.assign", DANA, "approved");
    expect(refusal()).toBe(AZURE_ASSIGNEE_REFUSAL);
    knowDana(agent.db);
    expect(refusal()).toBeUndefined();
  });
});
