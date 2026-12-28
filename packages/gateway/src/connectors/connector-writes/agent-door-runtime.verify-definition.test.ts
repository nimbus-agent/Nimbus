// The check of a tool against its approved definition, and the types the door names as accepted.
import { describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";

import { serviceOf } from "../../engine/service-of.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { insertUserMcpConnector } from "../user-mcp-store.ts";
import { createAgentDoor, DEFINITION_REFUSALS } from "./agent-door-runtime.ts";
import { definitionSha256 } from "./definition-hash.ts";
import {
  getDoorApproval,
  markDoorToolSuspended,
  removeDoorApprovals,
  upsertDoorApprovals,
} from "./door-approval-store.ts";
import {
  fullListing,
  type JsonSchemaInput,
  ROW,
  setupAgentDoorRuntimeTests,
} from "./testing/agent-door-runtime.test-helpers.ts";
import type { ConnectorWriteRow } from "./types.ts";

const fixture = setupAgentDoorRuntimeTests();
const { allow, approvedHashOf, door, userMcpPolicy } = fixture;

describe("verifyDefinition", () => {
  test("ok: lists the service once and the hash matches", async () => {
    allow("github_pr_merge");
    fixture.listings["github"] = fullListing("github");
    expect(await door().verifyDefinition("github.pr.merge")).toEqual({ ok: true });
    expect(fixture.listCalls).toEqual(["github"]);
  });

  test("a policy lockoff refuses at every check (the one after the owner's answer included), before any listing, and marks nothing (review round 3)", async () => {
    allow("github_pr_merge");
    fixture.listings["github"] = fullListing("github");
    const d = door();
    for (const capability of ["mcp_action", "connector_write_model_access"]) {
      fixture.policyOff = new Set([capability]);
      expect(await d.verifyDefinition("github.pr.merge")).toEqual({
        ok: false,
        code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        detail: DEFINITION_REFUSALS.noLongerAllowed,
      });
    }
    expect(fixture.listCalls).toEqual([]);
    fixture.policyOff = new Set();
    expect(await d.verifyDefinition("github.pr.merge")).toEqual({ ok: true });
  });

  test("a changed definition is ERR_AGENT_TOOL_SUSPENDED, marked once; a repeat lists nothing", async () => {
    allow("github_pr_merge");
    fixture.listings["github"] = fullListing("github", "changed by one byte");
    const d = door();
    const first = await d.verifyDefinition("github.pr.merge");
    expect(first).toMatchObject({ ok: false, code: "ERR_AGENT_TOOL_SUSPENDED" });
    expect(getDoorApproval(fixture.db, "agent", "github", "github_pr_merge")?.suspendedAt).toBe(
      1_000,
    );
    const again = await d.verifyDefinition("github.pr.merge");
    expect(again).toMatchObject({ ok: false, code: "ERR_AGENT_TOOL_SUSPENDED" });
    expect(fixture.listCalls).toEqual(["github"]);
    const audits = fixture.db
      .query(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
      )
      .get() as { n: number };
    expect(audits.n).toBe(1);
  });

  test("a tool the listing omits is refused, NOT suspended (OR-AD-14), and works when it returns", async () => {
    allow("github_pr_merge");
    const listing = fullListing("github");
    Reflect.deleteProperty(listing, mcpClientToolKey("github", "github_pr_merge"));
    fixture.listings["github"] = listing;
    const d = door();
    expect(await d.verifyDefinition("github.pr.merge")).toEqual({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notListed,
    });
    expect(
      getDoorApproval(fixture.db, "agent", "github", "github_pr_merge")?.suspendedAt,
    ).toBeNull();
    fixture.listings["github"] = fullListing("github");
    expect(await d.verifyDefinition("github.pr.merge")).toEqual({ ok: true });
  });

  test("a listing that is absent or rejects refuses and marks nothing", async () => {
    allow("github_pr_merge");
    const d = door();
    fixture.listings["github"] = undefined;
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.unlisted,
    });
    fixture.listings["github"] = "reject";
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      detail: DEFINITION_REFUSALS.unlisted,
    });
    expect(
      getDoorApproval(fixture.db, "agent", "github", "github_pr_merge")?.suspendedAt,
    ).toBeNull();
  });

  test("a schema that lost a key the preview names is refused, not suspended (drift)", async () => {
    const row = allow("github_pr_merge");
    const bare = {
      description: "d",
      inputSchema: toStandardSchema({ type: "object", properties: {} } as JsonSchemaInput),
    };
    // The approved hash is of THIS bare definition, so the hash matches and only the drift remains.
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: row.toolId, definitionSha256: definitionSha256(row.toolId, bare) as string }],
      2,
    );
    fixture.listings["github"] = {
      ...fullListing("github"),
      [mcpClientToolKey("github", row.toolId)]: bare,
    };
    expect(await door().verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      detail: DEFINITION_REFUSALS.drifted,
    });
    expect(getDoorApproval(fixture.db, "agent", "github", row.toolId)?.suspendedAt).toBeNull();
  });

  test("a Wave 4 row whose reader is not listed is refused; a wave 2-3 row is not held to it", async () => {
    allow("github_pr_merge");
    allow("github_issue_create");
    const listing = fullListing("github");
    const reader = ROW("github_pr_merge").before?.tool as string;
    Reflect.deleteProperty(listing, mcpClientToolKey("github", reader));
    fixture.listings["github"] = listing;
    const d = door();
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      detail: DEFINITION_REFUSALS.support,
    });
    expect(await d.verifyDefinition("github.issue.create")).toEqual({ ok: true });
  });

  test("a bound row whose prepare tool is not listed is refused", async () => {
    const row = allow("github_file_commit");
    const listing = fullListing("github");
    Reflect.deleteProperty(listing, mcpClientToolKey("github", row.bound?.prepare.tool as string));
    fixture.listings["github"] = listing;
    expect(await door().verifyDefinition("github.file.commit")).toMatchObject({
      ok: false,
      detail: DEFINITION_REFUSALS.support,
    });
  });

  test("a type with no approval, and an already-suspended one, never list the connector", async () => {
    const d = door();
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notApproved,
    });
    const row = allow("github_pr_merge");
    markDoorToolSuspended(fixture.db, "agent", "github", row.toolId, approvedHash(row), null, 4);
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      code: "ERR_AGENT_TOOL_SUSPENDED",
    });
    expect(fixture.listCalls).toEqual([]);
  });

  function approvedHash(row: ConnectorWriteRow): string {
    return getDoorApproval(fixture.db, "agent", serviceOf(row.actionType), row.toolId)
      ?.definitionSha256 as string;
  }

  /** A door whose listing resolves only after `mutate` ran against the store (the owner acting mid-await). */
  function doorMutatingDuringListing(mutate: () => void, listing: Record<string, unknown>) {
    return createAgentDoor({
      db: fixture.db,
      enforcedPolicy: () => ({ capabilitiesDisabled: fixture.policyOff }) as never,
      listServerTools: async () => {
        mutate();
        return listing;
      },
      tribalKbConfig: () => undefined,
      userMcpPolicy,
      isServiceConfigured: async () => true,
      now: () => 1_000,
    });
  }

  test("an approval re-approved with another hash during the listing is judged against the NEW hash: a listing of the old hash is changing and suspends the fresh row", async () => {
    const row = allow("github_pr_merge");
    const d = doorMutatingDuringListing(
      () =>
        upsertDoorApprovals(
          fixture.db,
          "agent",
          "github",
          [{ toolId: row.toolId, definitionSha256: "7".repeat(64) }],
          9,
        ),
      fullListing("github"),
    );
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      code: "ERR_AGENT_TOOL_SUSPENDED",
    });
    expect(getDoorApproval(fixture.db, "agent", "github", row.toolId)?.suspendedAt).toBe(1_000);
  });

  test("an approval re-approved during the listing with the hash the listing carries is ok", async () => {
    const row = allow("github_pr_merge");
    const listing = fullListing("github", "other");
    const newSha = definitionSha256(
      row.toolId,
      listing[mcpClientToolKey("github", row.toolId)],
    ) as string;
    const d = doorMutatingDuringListing(
      () =>
        upsertDoorApprovals(
          fixture.db,
          "agent",
          "github",
          [{ toolId: row.toolId, definitionSha256: newSha }],
          9,
        ),
      listing,
    );
    expect(await d.verifyDefinition("github.pr.merge")).toEqual({ ok: true });
  });

  test("an approval removed during the listing is refused as not approved, with no mark and no audit row", async () => {
    allow("github_pr_merge");
    const d = doorMutatingDuringListing(
      () => removeDoorApprovals(fixture.db, "github", "agent"),
      fullListing("github"),
    );
    expect(await d.verifyDefinition("github.pr.merge")).toEqual({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notApproved,
    });
    const audits = fixture.db
      .query(
        "SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'connector.writes.agent.suspend'",
      )
      .get() as { n: number };
    expect(audits.n).toBe(0);
  });

  test("an approval suspended during the listing is refused as suspended even though the listing matches", async () => {
    const row = allow("github_pr_merge");
    const d = doorMutatingDuringListing(
      () =>
        markDoorToolSuspended(
          fixture.db,
          "agent",
          "github",
          row.toolId,
          approvedHash(row),
          null,
          4,
        ),
      fullListing("github"),
    );
    expect(await d.verifyDefinition("github.pr.merge")).toMatchObject({
      ok: false,
      code: "ERR_AGENT_TOOL_SUSPENDED",
      detail: DEFINITION_REFUSALS.suspended,
    });
  });
});

describe("acceptedTypes", () => {
  test("lists approved types of configured services and approved user-MCP tools, sorted; never a suspended, unapproved or denied one", async () => {
    allow("github_pr_merge");
    const susp = allow("github_issue_create");
    markDoorToolSuspended(
      fixture.db,
      "agent",
      "github",
      susp.toolId,
      approvedHashOf(susp),
      null,
      3,
    );
    const types = await door().acceptedTypes();
    expect(types).toContain("github.pr.merge"); // approved
    expect(types).not.toContain("github.issue.create"); // suspended
    expect(types).not.toContain("github.issue.comment.create"); // formerly accepted, not approved
    expect(types).not.toContain("github.file.commit"); // denied
    expect(types).not.toContain("jira.issue.create"); // formerly accepted, not approved
    expect(types.some((t) => t.endsWith(".*"))).toBe(false); // no pattern entry
  });

  test("skips a service that is not configured, and lists an approved mcp_<id> tool only while user-MCP access is allowed", async () => {
    allow("github_pr_merge");
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "mcp_x",
      [{ toolId: "do_it", definitionSha256: "a".repeat(64) }],
      1,
    );
    fixture.configured.delete("github");
    const d = door();
    const types = await d.acceptedTypes();
    expect(types.some((t) => t.startsWith("github."))).toBe(false);
    expect(types).toContain("mcp_x.do_it");
    fixture.userMcpAllowed = false;
    expect(await d.acceptedTypes()).not.toContain("mcp_x.do_it");
    expect(types).toEqual([...types].sort((a, b) => a.localeCompare(b)));
  });

  test("is capped at 200 entries", async () => {
    for (let i = 0; i < 250; i++) {
      const id = `mcp_s${String(i).padStart(3, "0")}`;
      insertUserMcpConnector(fixture.db, {
        service_id: id,
        command: "srv",
        args_json: "[]",
        read_paths_json: "[]",
        net_hosts_json: "[]",
        model_access: 1,
      });
      upsertDoorApprovals(
        fixture.db,
        "agent",
        id,
        [{ toolId: "t", definitionSha256: "a".repeat(64) }],
        1,
      );
    }
    expect(await door().acceptedTypes()).toHaveLength(200);
  });
});
