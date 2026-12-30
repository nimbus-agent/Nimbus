import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../../../index/migrated-db-template.ts";
import { modelWriteRefusal } from "../model-write-refusals.ts";
import { AZURE_ASSIGNEE_REFUSAL } from "./azure-assignee.ts";

const ASSIGN = "azure_devops_ticket_assign";
let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

function person(id: string, email: string | null, azureId: string | null): void {
  db.run(
    "INSERT INTO person (id, display_name, canonical_email, azure_devops_id) VALUES (?, ?, ?, ?)",
    [id, id, email, azureId],
  );
}
const refusal = (assignee: unknown, index: Database | undefined = db) =>
  modelWriteRefusal(
    ASSIGN,
    { ticketId: 7, assignee },
    { chatops: undefined, kb: undefined, index },
  );

describe("whom the model may assign a ticket to", () => {
  test("one person known from Azure DevOps, whatever the case of the address", () => {
    person("p1", "Dana@Example.com", "guid-1");
    expect(refusal("dana@example.COM")).toBeUndefined();
  });

  test("nobody is always allowed", () => {
    expect(refusal("")).toBeUndefined();
    expect(
      modelWriteRefusal(ASSIGN, { assignee: "" }, { chatops: undefined, kb: undefined }),
    ).toBeUndefined();
  });

  test.each([
    ["stranger@example.com"],
    [" dana@example.com"],
    ["Dana"],
    ["%"],
    [null],
    [7],
    [undefined],
    [["dana@example.com"]],
  ])("%j is refused", (assignee) => {
    person("p1", "dana@example.com", "guid-1");
    expect(refusal(assignee)).toBe(AZURE_ASSIGNEE_REFUSAL);
  });

  test.each([null, ""])("a person without an Azure DevOps account (%j) is refused", (azureId) => {
    person("p1", "dana@example.com", azureId);
    expect(refusal("dana@example.com")).toBe(AZURE_ASSIGNEE_REFUSAL);
  });

  test("an address two people have is refused", () => {
    person("p1", "dana@example.com", "guid-1");
    person("p2", "DANA@example.com", "guid-2");
    expect(refusal("dana@example.com")).toBe(AZURE_ASSIGNEE_REFUSAL);
  });

  test("without a readable index nobody can be assigned", () => {
    const closed = openMigratedMemoryDb();
    closed.close();
    expect(refusal("dana@example.com", closed)).toBe(AZURE_ASSIGNEE_REFUSAL);
    const input = { assignee: "dana@example.com" };
    expect(modelWriteRefusal(ASSIGN, input, { chatops: undefined, kb: undefined })).toBe(
      AZURE_ASSIGNEE_REFUSAL,
    );
  });

  test("the text names nobody", () => {
    expect(AZURE_ASSIGNEE_REFUSAL).not.toContain("@");
  });
});
