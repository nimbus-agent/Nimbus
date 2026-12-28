// A check that throws while a type is described: one unavailable entry, and nothing of the error.
import { describe, expect, test } from "bun:test";

import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { DESCRIBE_UNCHECKED_REASON } from "./agent-door-runtime.ts";
import { getDoorApproval } from "./door-approval-store.ts";
import {
  entryFor,
  fullListing,
  setupAgentDoorRuntimeTests,
} from "./testing/agent-door-runtime.test-helpers.ts";

const fixture = setupAgentDoorRuntimeTests();
const { allow, door, suspendAudits } = fixture;

describe("describe (AD3a-2b)", () => {
  describe("a check that throws is one unavailable entry with a fixed text", () => {
    const SECRET = "SQLITE_CORRUPT: /home/owner/nimbus.db secret-detail";

    test("a failing suspension audit append: that type is unavailable, the next is described, nothing is left suspended", async () => {
      const merge = allow("github_pr_merge");
      allow("github_issue_create");
      const listing = fullListing("github");
      listing[mcpClientToolKey("github", merge.toolId)] = entryFor(merge, "changed by one byte");
      fixture.listings["github"] = listing;
      fixture.db.run(
        "CREATE TRIGGER audit_boom BEFORE INSERT ON audit_log WHEN NEW.action_type = 'connector.writes.agent.suspend' BEGIN SELECT RAISE(ABORT, 'SQLITE_BOOM_TEXT'); END",
      );
      const out = await door().describe(["github.pr.merge", "github.issue.create"]);
      expect(out[0]).toEqual({
        actionType: "github.pr.merge",
        state: "unavailable",
        reason: DESCRIBE_UNCHECKED_REASON,
      });
      expect(out[1]).toMatchObject({ actionType: "github.issue.create", state: "approved" });
      expect(JSON.stringify(out)).not.toContain("SQLITE_BOOM_TEXT");
      expect(
        getDoorApproval(fixture.db, "agent", "github", "github_pr_merge")?.suspendedAt,
      ).toBeNull();
      expect(suspendAudits()).toBe(0);
    });

    test("an isServiceConfigured that throws", async () => {
      allow("github_issue_create");
      allow("slack_message_post");
      fixture.listings["slack"] = fullListing("slack");
      const d = door({
        isServiceConfigured: async (s) => {
          if (s === "github") throw new Error(SECRET);
          return true;
        },
      });
      const out = await d.describe(["github.issue.create", "slack.message.post"]);
      expect(out[0]).toEqual({
        actionType: "github.issue.create",
        state: "unavailable",
        reason: DESCRIBE_UNCHECKED_REASON,
      });
      expect(out[1]).toMatchObject({ state: "approved" });
      expect(JSON.stringify(out)).not.toContain("secret-detail");
    });

    test("a listing function that throws synchronously", async () => {
      allow("github_issue_create");
      const d = door({
        listServerTools: ((): Promise<undefined> => {
          throw new Error(SECRET);
        }) as never,
      });
      const out = await d.describe(["github.issue.create"]);
      expect(out).toEqual([
        {
          actionType: "github.issue.create",
          state: "unavailable",
          reason: DESCRIBE_UNCHECKED_REASON,
        },
      ]);
      expect(JSON.stringify(out)).not.toContain("secret-detail");
    });

    test("a verdict that throws (an unreadable database) is unavailable too", async () => {
      allow("github_issue_create");
      fixture.db.run("DROP TABLE connector_write_door_approval");
      const out = await door().describe(["github.issue.create"]);
      expect(out).toEqual([
        {
          actionType: "github.issue.create",
          state: "unavailable",
          reason: DESCRIBE_UNCHECKED_REASON,
        },
      ]);
    });

    test("the summary fails closed per service: a configured check that throws omits that service and does not throw", async () => {
      allow("github_issue_create");
      allow("slack_message_post");
      const d = door({
        isServiceConfigured: async (s) => {
          if (s === "github") throw new Error(SECRET);
          return true;
        },
      });
      const rows = await d.describe(undefined);
      const types = rows.map((r) => r.actionType);
      expect(types).toContain("slack.message.post");
      expect(types.some((t) => t.startsWith("github."))).toBe(false);
      expect(JSON.stringify(rows)).not.toContain("secret-detail");
    });
  });
});
