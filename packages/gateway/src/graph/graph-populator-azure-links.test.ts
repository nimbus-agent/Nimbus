import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
  issue("azure_devops", "123", { ado_project_id: "p" });
  issue("github", "acme/api#issue-123", { repo: "acme/api", number: 123 });
});
afterEach(() => db.close());

function issue(service: string, externalId: string, metadata: Record<string, unknown>): void {
  upsertIndexedItem(db, {
    service,
    type: "issue",
    externalId,
    title: externalId,
    modifiedAt: 1,
    syncedAt: 1,
    metadata,
  });
}

function pullRequest(title: string, bodyPreview = ""): void {
  upsertIndexedItem(db, {
    service: "github",
    type: "pr",
    externalId: "acme/api#9",
    title,
    bodyPreview,
    modifiedAt: 2,
    syncedAt: 2,
    metadata: { repo: "acme/api", number: 9, state: "open" },
  });
}

const resolved = (): string[] =>
  (
    db
      .query(
        `SELECT t.external_id AS id FROM graph_relation r JOIN graph_entity t ON t.id = r.to_id
          WHERE r.type = 'resolves' ORDER BY t.external_id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id);

describe("a pull request that names an Azure DevOps ticket", () => {
  test("links the ticket, and not the issue of the same number", () => {
    pullRequest("Pay again AB#123");
    expect(resolved()).toEqual(["azure_devops:123"]);
  });

  test("both forms side by side link both", () => {
    pullRequest("Pay again", "AB#123 and #123");
    expect(resolved()).toEqual(["azure_devops:123", "github:acme/api#issue-123"]);
  });

  test("a bare number stays the repository's own", () => {
    pullRequest("Fixes #123");
    expect(resolved()).toEqual(["github:acme/api#issue-123"]);
  });

  test("a ticket that is not indexed links nothing", () => {
    pullRequest("Fixes AB#124");
    expect(resolved()).toEqual([]);
  });
});
