import { expect, test } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { createIndexTools } from "./index-tools.ts";

type Run = (input: unknown) => Promise<unknown>;

test("the model, which may be a remote one, is not given the assignees' ids", async () => {
  const db = openMigratedMemoryDb();
  upsertIndexedItem(db, {
    service: "jira",
    type: "issue",
    externalId: "SHOP-1",
    title: "Checkout fails",
    modifiedAt: 1,
    syncedAt: 1,
    metadata: { key: "SHOP-1", status: "Open", assignee_ids: ["acct-7"] },
  });
  const tools = createIndexTools({
    localIndex: new LocalIndex(db),
    contextWindowItems: 5,
    searchPriority: new Map(),
  });
  const search = await (tools.searchLocalIndex.execute as unknown as Run)({
    query: "checkout",
    semantic: false,
  });
  const more = await (tools.fetchMoreIndexResults.execute as unknown as Run)({
    service: "jira",
    indexedType: "issue",
  });
  for (const result of [search, more].map((r) => JSON.stringify(r))) {
    expect(result).toContain("Checkout fails");
    expect(result).toContain('"status":"Open"');
    expect(result).not.toContain("acct-7");
  }
  db.close();
});
