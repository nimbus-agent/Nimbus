import { describe, expect, test } from "bun:test";
import { LAZY_MESH } from "../connectors/lazy-mesh/keys.ts";
import { setupMeshFirstPartyListingTests } from "../connectors/lazy-mesh/testing/mesh-first-party-listing.test-helpers.ts";

const { build } = setupMeshFirstPartyListingTests();

describe("I22 — the dispatcher's one-connector listing obeys the org's connector allowlist", () => {
  test("a blocked service lists nothing and starts nothing; an allowed one beside it does", async () => {
    const tool = { execute: async () => "ran" };
    const { m, ensures } = await build({
      allowed: (service: string) => service !== "jira",
      slots: {
        [LAZY_MESH.jira]: { jira_jira_issue_create: tool },
        [LAZY_MESH.github]: { github_github_issue_create: tool },
      },
    });
    expect(await m.listFirstPartyToolsForDispatcher("jira")).toEqual({});
    expect(ensures()).toBe(0);
    expect(Object.keys((await m.listFirstPartyToolsForDispatcher("github")) ?? {})).toEqual([
      "github_github_issue_create",
    ]);
    expect(ensures()).toBe(1);
  });
});
