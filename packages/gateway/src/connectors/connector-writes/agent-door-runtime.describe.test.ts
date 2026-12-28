// What an agent is told about each type: the summary, and one type in detail.
import { describe, expect, test } from "bun:test";
import { toStandardSchema } from "@mastra/core/schema";

import type { ActionDescription } from "../../mcp-sink/capture-types.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { DEFINITION_REFUSALS, DESCRIBE_NOT_PROPOSABLE_REASON } from "./agent-door-runtime.ts";
import { definitionSha256 } from "./definition-hash.ts";
import {
  getDoorApproval,
  markDoorToolSuspended,
  removeDoorApprovals,
  upsertDoorApprovals,
} from "./door-approval-store.ts";
import { raiseWriteEnablementWave } from "./enablement-store.ts";
import { setIacGrants } from "./iac-grants.ts";
import { setK8sGrants } from "./k8s-grants.ts";
import {
  fullListing,
  type JsonSchemaInput,
  ROW,
  setupAgentDoorRuntimeTests,
} from "./testing/agent-door-runtime.test-helpers.ts";
import { previewTemplateKeys } from "./types.ts";

const fixture = setupAgentDoorRuntimeTests();
const { allow, approvedHashOf, door, suspendAudits } = fixture;

describe("describe (AD3a-2b)", () => {
  const byType = (rows: readonly ActionDescription[], type: string): ActionDescription => {
    const hit = rows.find((r) => r.actionType === type);
    if (hit === undefined) throw new Error(`no entry for ${type}`);
    return hit;
  };

  test("the summary lists what acceptedTypes lists plus the suspended types, with the wave, the typed-confirmation flag and the bound flag, and lists nothing", async () => {
    allow("github_pr_merge");
    allow("github_issue_create");
    const closeRow = allow("github_pr_close");
    markDoorToolSuspended(
      fixture.db,
      "agent",
      "github",
      closeRow.toolId,
      approvedHashOf(closeRow),
      null,
      4,
    );
    const d = door();
    const rows = await d.describe(undefined);
    const accepted = await d.acceptedTypes();
    expect(fixture.listCalls).toEqual([]);
    const types = rows.map((r) => r.actionType);
    for (const t of accepted) expect(types, t).toContain(t);
    expect(types).toContain("github.pr.close");
    expect(types).toEqual(types.toSorted((a, b) => a.localeCompare(b)));
    expect(byType(rows, "github.pr.merge")).toEqual({
      actionType: "github.pr.merge",
      state: "approved",
      wave: 4,
      typedConfirm: true,
      bound: false,
    });
    expect(byType(rows, "github.issue.create")).toMatchObject({
      state: "approved",
      wave: 2,
      typedConfirm: false,
    });
    expect(byType(rows, "github.pr.close")).toEqual({
      actionType: "github.pr.close",
      state: "suspended",
      reason: DEFINITION_REFUSALS.suspended,
    });
    // Nothing the owner has not approved appears: no legacy entry, no `<id>.*` pattern.
    expect(types).not.toContain("slack.message.post");
    expect(types.some((t) => t.endsWith(".*"))).toBe(false);
    expect(JSON.stringify(rows)).not.toContain("legacy");
    // No summary entry carries a description or a schema.
    expect(JSON.stringify(rows)).not.toContain("inputSchema");
    expect(JSON.stringify(rows)).not.toContain("description");
  });

  test("a bound row is flagged bound in the summary", async () => {
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    allow("github_file_commit");
    expect(byType(await door().describe(undefined), "github.file.commit")).toMatchObject({
      state: "approved",
      bound: true,
      typedConfirm: true,
    });
  });

  test("a detailed call returns description and schema for an approved type that passes verifyDefinition in the same call, listing its service once", async () => {
    allow("github_pr_merge");
    allow("github_issue_create");
    fixture.listings["github"] = fullListing("github");
    const d = door();
    const out = await d.describe(["github.pr.merge", "github.issue.create"]);
    expect(fixture.listCalls).toEqual(["github"]);
    expect(out.map((r) => r.state)).toEqual(["approved", "approved"]);
    for (const r of out) {
      if (r.state !== "approved") throw new Error("unreachable");
      expect(typeof r.description).toBe("string");
      expect(r.inputSchema?.["type"]).toBe("object");
      expect(await d.verifyDefinition(r.actionType)).toEqual({ ok: true });
    }
  });

  test("a changed definition is suspended with no description, no schema and no hash material; the first observer records one audit row", async () => {
    allow("github_pr_merge");
    fixture.listings["github"] = fullListing("github", "changed by one byte");
    const out = await door().describe(["github.pr.merge"]);
    expect(out).toEqual([
      {
        actionType: "github.pr.merge",
        state: "suspended",
        reason: DEFINITION_REFUSALS.suspended,
      },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/[0-9a-f]{12,}/);
    expect(getDoorApproval(fixture.db, "agent", "github", "github_pr_merge")?.suspendedAt).toBe(
      1_000,
    );
    expect(suspendAudits()).toBe(1);
    // A second call finds it already suspended: no second row, no listing.
    fixture.listCalls.length = 0;
    expect(await door().describe(["github.pr.merge"])).toEqual(out);
    expect(fixture.listCalls).toEqual([]);
    expect(suspendAudits()).toBe(1);
  });

  test("a missing tool, a drifted schema, an unlisted connector and a missing Wave 4 reader are unavailable with the fixed text and mark nothing", async () => {
    const merge = allow("github_pr_merge");
    allow("github_issue_create");
    const d = door();
    // missing
    const missing = fullListing("github");
    Reflect.deleteProperty(missing, mcpClientToolKey("github", "github_issue_create"));
    fixture.listings["github"] = missing;
    expect(await d.describe(["github.issue.create"])).toEqual([
      {
        actionType: "github.issue.create",
        state: "unavailable",
        reason: DEFINITION_REFUSALS.notListed,
      },
    ]);
    // unlisted
    fixture.listings["github"] = undefined;
    expect(await d.describe(["github.issue.create"])).toEqual([
      {
        actionType: "github.issue.create",
        state: "unavailable",
        reason: DEFINITION_REFUSALS.unlisted,
      },
    ]);
    // missing Wave 4 reader
    const noReader = fullListing("github");
    Reflect.deleteProperty(noReader, mcpClientToolKey("github", merge.before?.tool as string));
    fixture.listings["github"] = noReader;
    expect(await d.describe(["github.pr.merge"])).toEqual([
      {
        actionType: "github.pr.merge",
        state: "unavailable",
        reason: DEFINITION_REFUSALS.support,
      },
    ]);
    // drifted
    const bare = {
      description: "d",
      inputSchema: toStandardSchema({ type: "object", properties: {} } as JsonSchemaInput),
    };
    const issue = ROW("github_issue_create");
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: issue.toolId, definitionSha256: definitionSha256(issue.toolId, bare) as string }],
      2,
    );
    fixture.listings["github"] = {
      ...fullListing("github"),
      [mcpClientToolKey("github", issue.toolId)]: bare,
    };
    expect(await d.describe(["github.issue.create"])).toEqual([
      {
        actionType: "github.issue.create",
        state: "unavailable",
        reason: DEFINITION_REFUSALS.drifted,
      },
    ]);
    for (const toolId of ["github_pr_merge", "github_issue_create"]) {
      expect(getDoorApproval(fixture.db, "agent", "github", toolId)?.suspendedAt).toBeNull();
    }
    expect(suspendAudits()).toBe(0);
  });

  test("an approval suspended while the configured check awaits is suspended, with no listing", async () => {
    const row = allow("github_issue_create");
    const mutating = (mutate: () => void) =>
      door({
        isServiceConfigured: async () => {
          mutate();
          return true;
        },
      });
    const suspended = await mutating(() =>
      markDoorToolSuspended(
        fixture.db,
        "agent",
        "github",
        row.toolId,
        approvedHashOf(row),
        null,
        4,
      ),
    ).describe(["github.issue.create"]);
    expect(suspended).toEqual([
      {
        actionType: "github.issue.create",
        state: "suspended",
        reason: DEFINITION_REFUSALS.suspended,
      },
    ]);
    expect(fixture.listCalls).toEqual([]);
  });

  test("an approval removed between the verdict and the listing is unavailable as not approved", async () => {
    allow("github_issue_create");
    fixture.configured.add("github");
    const d = door({
      isServiceConfigured: async () => {
        removeDoorApprovals(fixture.db, "github", "agent");
        return true;
      },
    });
    // The verdict was read before the configured check awaited: it said approved, and the row is now gone.
    const out = await d.describe(["github.issue.create"]);
    expect(out[0]).toEqual({
      actionType: "github.issue.create",
      state: "unavailable",
      reason: DEFINITION_REFUSALS.notApproved,
    });
  });

  test("a formerly accepted type the owner has not approved is not_proposable and causes no listing", async () => {
    const out = await door().describe(["slack.message.post"]);
    expect(out).toEqual([
      {
        actionType: "slack.message.post",
        state: "not_proposable",
        reason: DESCRIBE_NOT_PROPOSABLE_REASON,
      },
    ]);
    expect(fixture.listCalls).toEqual([]);
  });

  test("an unapproved user-MCP tool is not_proposable and starts nothing", async () => {
    const out = await door().describe(["mcp_x.do_it"]);
    expect(out).toEqual([
      {
        actionType: "mcp_x.do_it",
        state: "not_proposable",
        reason: DESCRIBE_NOT_PROPOSABLE_REASON,
      },
    ]);
    expect(fixture.listCalls).toEqual([]);
  });

  test("an unknown type is not_proposable, an unconfigured service is unavailable, and neither lists", async () => {
    allow("github_issue_create");
    fixture.configured.delete("github");
    const out = await door().describe(["nonsense.type", "github.issue.create"]);
    expect(out[0]).toEqual({
      actionType: "nonsense.type",
      state: "not_proposable",
      reason: DESCRIBE_NOT_PROPOSABLE_REASON,
    });
    expect(out[1]).toEqual({
      actionType: "github.issue.create",
      state: "unavailable",
      reason: "github is not configured on this machine",
    });
    expect(fixture.listCalls).toEqual([]);
  });

  test("every denial class and an unknown type give the same fixed reason, and no class name appears in any reply", async () => {
    const replies: ActionDescription[] = [];
    const ask = async (type: string, d = door()): Promise<void> => {
      replies.push(...(await d.describe([type])));
    };
    await ask("nonsense.type"); // unknown
    await ask("github.pr.merge"); // agent_not_enabled
    raiseWriteEnablementWave(fixture.db, "github", 3, 1);
    await ask("github.pr.merge"); // agent_wave
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    await ask("github.pr.merge"); // agent_not_approved
    raiseWriteEnablementWave(fixture.db, "iac", 4, 1);
    await ask("iac.terraform.destroy"); // agent_never_offered
    allow("github_pr_merge");
    fixture.policyOff = new Set(["connector_write_model_access"]);
    await ask("github.pr.merge"); // agent_policy
    fixture.policyOff = new Set();
    allow("gmail_thread_archive");
    await ask("gmail.thread.archive", door({ grantedScopes: () => ({ gmail: "x" }) })); // agent_no_scope
    const base = ROW("github_issue_create");
    await ask(
      "fake.thing",
      door({
        rows: [
          { ...base, toolId: "fake_a", actionType: "fake.thing" },
          { ...base, toolId: "fake_b", actionType: "fake.thing" },
        ],
      }),
    ); // agent_unroutable
    expect(replies).toHaveLength(8);
    for (const r of replies) {
      expect(r.state).toBe("not_proposable");
      if (r.state === "not_proposable") expect(r.reason).toBe(DESCRIBE_NOT_PROPOSABLE_REASON);
    }
    expect(JSON.stringify(replies)).not.toContain("agent_");
    expect(DESCRIBE_NOT_PROPOSABLE_REASON).not.toContain("agent_");
  });

  test("a suspended type of an unconfigured service is omitted from the summary and unavailable in detail (the two agree)", async () => {
    const row = allow("github_issue_create");
    markDoorToolSuspended(fixture.db, "agent", "github", row.toolId, approvedHashOf(row), null, 4);
    fixture.configured.delete("github");
    const d = door();
    expect((await d.describe(undefined)).map((r) => r.actionType)).not.toContain(
      "github.issue.create",
    );
    expect(await d.describe(["github.issue.create"])).toEqual([
      {
        actionType: "github.issue.create",
        state: "unavailable",
        reason: "github is not configured on this machine",
      },
    ]);
  });

  test("a bound field is absent from the described schema even when the listing declares it", async () => {
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    const row = ROW("github_file_commit");
    const keys = [...previewTemplateKeys(row.preview as never)];
    const entry = {
      description: "commits",
      inputSchema: toStandardSchema({
        type: "object",
        properties: {
          ...Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
          expectedHeadSha: { type: "string" },
          repo: { type: "string" },
        },
        required: ["expectedHeadSha", "repo"],
      } as JsonSchemaInput),
    };
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: row.toolId, definitionSha256: definitionSha256(row.toolId, entry) as string }],
      1,
    );
    fixture.listings["github"] = {
      ...fullListing("github"),
      [mcpClientToolKey("github", row.toolId)]: entry,
    };
    const [out] = await door().describe(["github.file.commit"]);
    if (out?.state !== "approved") throw new Error(JSON.stringify(out));
    expect(Object.keys(out.inputSchema?.["properties"] as object)).not.toContain("expectedHeadSha");
    expect(Object.keys(out.inputSchema?.["properties"] as object)).toContain("repo");
    expect(out.inputSchema?.["required"]).toEqual(["repo"]);
    expect(out.description).not.toContain("expectedHeadSha");
  });

  test("the Terraform directories and the Kubernetes pairs are named, a server address never is", async () => {
    raiseWriteEnablementWave(fixture.db, "iac", 4, 1);
    setIacGrants(
      fixture.db,
      { workdirs: ["/srv/infra/prod"], clouds: [], regions: [], net: [] },
      1,
    );
    allow("iac_terraform_apply");
    fixture.listings["iac"] = fullListing("iac");
    const [out] = await door().describe(["iac.terraform.apply"]);
    if (out?.state !== "approved") throw new Error(JSON.stringify(out));
    expect(out.description).toContain("/srv/infra/prod");

    raiseWriteEnablementWave(fixture.db, "kubernetes", 4, 1);
    setK8sGrants(
      fixture.db,
      [
        {
          context: "prod-ctx",
          namespace: "payments",
          server: "10.9.8.7:6443",
          credentialForm: "token",
        },
      ],
      1,
    );
    fixture.configured.add("kubernetes");
    allow("k8s_rollout_restart");
    fixture.listings["kubernetes"] = fullListing("kubernetes");
    const [k] = await door().describe(["kubernetes.rollout.restart"]);
    if (k?.state !== "approved") throw new Error(JSON.stringify(k));
    expect(k.description).toContain("prod-ctx/payments");
    expect(JSON.stringify(k)).not.toContain("10.9.8.7");
  });
});
