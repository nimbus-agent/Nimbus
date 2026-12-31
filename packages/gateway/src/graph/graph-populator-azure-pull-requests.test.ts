import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { selectChangeForDeployment } from "../agents/_lib/deployment-links.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
  for (const n of ["12", "13"]) item("azure_devops", "issue", n, {});
});
afterEach(() => db.close());

function item(
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown>,
  title = externalId,
): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title,
    modifiedAt: 1,
    syncedAt: 1,
    metadata,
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

const REPO = { repo: "acme/pay/api", number: 40, state: "open" };

describe("a pull request of Azure DevOps", () => {
  test("links the tickets it is joined with, and one its text names by the bare number", () => {
    item("azure_devops", "pr", "pr-40", { ...REPO, work_items: [12, 99, "x"] }, "Repairs #13");
    expect(resolved()).toEqual(["azure_devops:12", "azure_devops:13"]);
  });

  test("a pull request on GitHub does neither", () => {
    item("github", "pr", "acme/api#40", { ...REPO, work_items: [12] }, "Repairs #13");
    expect(resolved()).toEqual([]);
  });

  test("is found from the deployment of the commit it was merged as", () => {
    const sha = "b".repeat(40);
    item("azure_devops", "pr", "pr-40", {
      ...REPO,
      state: "merged",
      merged: true,
      merge_commit_sha: sha,
    });
    const found = selectChangeForDeployment(db, { id: "none", sha }, ["azure_devops"]);
    expect(found?.change).toMatchObject({ id: "azure_devops:pr-40" });
  });
});
