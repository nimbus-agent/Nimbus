import { describe, expect, test } from "bun:test";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { computePendingMetaByService, REBODY_IMPROVABLE_TYPES } from "./index-rebody-rpc.ts";

describe("the rows of Azure DevOps", () => {
  test("only tickets and pull requests are asked for a version; a review never waits for one", () => {
    const db = createMemoryIndexDb();
    const { upsertItem } = syncTestContext(db, createStubVault({}), "azure_devops");
    for (const type of ["issue", "pr", "reviewer_state"]) {
      upsertItem({
        service: "azure_devops",
        type,
        externalId: type,
        title: type,
        body: "",
        modifiedAt: 1,
        metadata: {},
        pinned: false,
        syncedAt: 1,
      });
    }
    expect(computePendingMetaByService(db)).toEqual({ azure_devops: 2 });
    expect(REBODY_IMPROVABLE_TYPES.has("azure_devops:pr")).toBe(true);
    expect(REBODY_IMPROVABLE_TYPES.has("azure_devops:reviewer_state")).toBe(true);
    db.close();
  });
});
