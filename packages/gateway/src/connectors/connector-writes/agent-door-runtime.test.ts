// What the door answers for a type (every fact read at the call), and the refusals of an approved proposal.
import { describe, expect, test } from "bun:test";

import { serviceOf } from "../../engine/service-of.ts";
import type { AgentDoor } from "./agent-door-runtime.ts";
import { COMMIT_PATH_REFUSAL } from "./commit-paths.ts";
import { definitionSha256 } from "./definition-hash.ts";
import {
  getDoorApproval,
  markDoorToolSuspended,
  removeDoorApprovals,
  upsertDoorApprovals,
} from "./door-approval-store.ts";
import {
  OBSIDIAN_APPEND_TOOL_ID,
  raiseWriteEnablementWave,
  removeModelWriteEnablement,
  setModelWriteEnablement,
} from "./enablement-store.ts";
import { FORMERLY_PROPOSABLE } from "./formerly-proposable.test-helpers.ts";
import { removeIacGrants, setIacGrants } from "./iac-grants.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { removeK8sGrants, setK8sGrants } from "./k8s-grants.ts";
import { MODEL_NEVER_OFFERED_REASONS, MODEL_NEVER_OFFERED_TOOL_IDS } from "./model-offerable.ts";
import {
  BROADCAST_MENTION_REFUSAL,
  CHATOPS_CHANNEL_REFUSAL,
  GITLAB_QUICK_ACTION_REFUSAL,
  GITLAB_SCOPED_LABEL_REFUSAL,
  KNOWLEDGE_BASE_REFUSAL,
} from "./model-write-refusals.ts";
import {
  entryFor,
  ROW,
  setupAgentDoorRuntimeTests,
} from "./testing/agent-door-runtime.test-helpers.ts";
import type { ConnectorWriteRow } from "./types.ts";

const fixture = setupAgentDoorRuntimeTests();
const { allow, door } = fixture;

describe("the seven mail sends", () => {
  const sends = Object.entries(MODEL_NEVER_OFFERED_REASONS)
    .filter(([, reason]) => reason.startsWith("mail sends are never offered"))
    .map(([id]) => id);

  test("there are seven, and each is denied agent_never_offered even with its service enabled and the tool approved by name", () => {
    expect(sends).toHaveLength(7);
    for (const toolId of sends) {
      const row = ROW(toolId);
      const service = serviceOf(row.actionType);
      raiseWriteEnablementWave(fixture.db, service, row.wave, 1);
      upsertDoorApprovals(
        fixture.db,
        "agent",
        service,
        [{ toolId, definitionSha256: definitionSha256(toolId, entryFor(row)) as string }],
        1,
      );
      expect(door().verdict(row.actionType), toolId).toEqual({
        kind: "denied",
        class: "agent_never_offered",
      });
    }
  });
});

describe("verdict", () => {
  test("an unapproved tool of a --model server is denied agent_not_approved (AD3b); an unregistered server and a malformed name are as before", () => {
    const d = door();
    expect(d.verdict("mcp_x.do_it")).toEqual({ kind: "denied", class: "agent_not_approved" });
    expect(d.verdict("mcp_y.do_it")).toEqual({ kind: "denied", class: "user_mcp_not_registered" });
    expect(d.verdict("mcp_x.bad name")).toEqual({ kind: "unknown" });
    expect(d.verdict("mcp_x.")).toEqual({ kind: "unknown" });
  });

  test("a user-MCP tool approved by name is proposable while policy allows, else agent_policy", () => {
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "mcp_x",
      [{ toolId: "do_it", definitionSha256: "a".repeat(64) }],
      1,
    );
    const d = door();
    expect(d.verdict("mcp_x.do_it")).toEqual({ kind: "proposable", basis: "approved" });
    fixture.userMcpAllowed = false;
    expect(d.verdict("mcp_x.do_it")).toEqual({ kind: "denied", class: "agent_policy" });
  });

  test("only an approved bound row is marked boundInput; an approved plain row and an unapproved type are not", () => {
    allow("github_issue_create");
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    allow("github_file_commit");
    const d = door();
    expect(d.verdict("github.issue.create")).toEqual({ kind: "proposable", basis: "approved" });
    expect(d.verdict("github.file.commit")).toEqual({
      kind: "proposable",
      basis: "approved",
      boundInput: true,
    });
    expect(d.verdict("slack.message.post")).toEqual({
      kind: "denied",
      class: "agent_not_enabled",
    });
  });

  test("an unknown type is unknown", () => {
    expect(door().verdict("nope.thing")).toEqual({ kind: "unknown" });
  });

  test("with an empty door table NO first-party type is proposable (AD3b: the earlier 47 are refused)", () => {
    const d = door();
    const types = new Set(CONNECTOR_WRITE_ROWS.map((r) => r.actionType));
    expect(types.size).toBeGreaterThan(100);
    for (const t of types) {
      expect(d.verdict(t).kind, t).not.toBe("proposable");
    }
    expect(FORMERLY_PROPOSABLE).toHaveLength(47);
    for (const t of FORMERLY_PROPOSABLE) {
      expect(d.verdict(t), t).toMatchObject({ kind: "denied" });
    }
  });

  test("with every row enabled and approved by name, a never-offered row is still never proposable", () => {
    const d = door();
    for (const r of CONNECTOR_WRITE_ROWS) {
      const service = serviceOf(r.actionType);
      raiseWriteEnablementWave(fixture.db, service, r.wave, 1);
      upsertDoorApprovals(
        fixture.db,
        "agent",
        service,
        [{ toolId: r.toolId, definitionSha256: definitionSha256(r.toolId, entryFor(r)) as string }],
        1,
      );
    }
    let proposable = 0;
    for (const r of CONNECTOR_WRITE_ROWS) {
      const v = d.verdict(r.actionType);
      if (MODEL_NEVER_OFFERED_TOOL_IDS.has(r.toolId)) {
        expect(v.kind, r.toolId).not.toBe("proposable");
      }
      if (v.kind === "proposable") proposable++;
    }
    expect(proposable).toBeGreaterThan(50);
  });

  test("an approved, enabled type is proposable on the approved basis", () => {
    allow("github_issue_create");
    expect(door().verdict("github.issue.create")).toEqual({
      kind: "proposable",
      basis: "approved",
    });
  });

  test("a Wave 4 row is approved only with --wave 4 AND the approval by name", () => {
    const d = door();
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_not_enabled" });
    raiseWriteEnablementWave(fixture.db, "github", 3, 1);
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_wave" });
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_not_approved" });
    allow("github_pr_merge");
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "proposable", basis: "approved" });
  });

  test("a bound row with no approval is denied; with one it is approved", () => {
    const d = door();
    expect(d.verdict("github.file.commit")).toEqual({ kind: "denied", class: "agent_not_enabled" });
    raiseWriteEnablementWave(fixture.db, "github", 4, 1);
    expect(d.verdict("github.file.commit")).toEqual({
      kind: "denied",
      class: "agent_not_approved",
    });
    allow("github_file_commit");
    expect(d.verdict("github.file.commit")).toEqual({
      kind: "proposable",
      basis: "approved",
      boundInput: true,
    });
  });

  test("a never-offered non-mail row is denied, even when its service is enabled", () => {
    raiseWriteEnablementWave(fixture.db, "iac", 4, 1);
    expect(door().verdict("iac.terraform.destroy")).toEqual({
      kind: "denied",
      class: "agent_never_offered",
    });
  });

  test("a suspended approval is suspended", () => {
    const row = allow("github_issue_create");
    const sha = definitionSha256(row.toolId, entryFor(row)) as string;
    expect(
      markDoorToolSuspended(fixture.db, "agent", "github", row.toolId, sha, "9".repeat(64), 5),
    ).toBe(true);
    expect(door().verdict("github.issue.create")).toEqual({ kind: "suspended" });
  });

  test("a suspended approval is suspended even when its service has since been disabled", () => {
    const row = allow("github_issue_create");
    const sha = definitionSha256(row.toolId, entryFor(row)) as string;
    markDoorToolSuspended(fixture.db, "agent", "github", row.toolId, sha, null, 5);
    removeModelWriteEnablement(fixture.db, "github");
    expect(door().verdict("github.issue.create")).toEqual({ kind: "suspended" });
  });

  test("the Slack DM row is unreachable: slack.message.post resolves to the channel row", () => {
    allow("slack_message_post");
    expect(door().verdict("slack.message.post")).toEqual({ kind: "proposable", basis: "approved" });
  });

  test("under a connector_write_model_access lockoff an approved type is agent_policy (no earlier door to fall back to)", () => {
    allow("github_issue_create");
    allow("github_pr_merge");
    fixture.policyOff = new Set(["connector_write_model_access"]);
    const d = door();
    expect(d.verdict("github.issue.create")).toEqual({ kind: "denied", class: "agent_policy" });
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_policy" });
  });

  test("an unreadable policy refuses an approved type (fail closed)", () => {
    allow("github_issue_create");
    allow("github_pr_merge");
    fixture.policyThrows = true;
    const d = door();
    expect(d.verdict("github.issue.create")).toEqual({ kind: "denied", class: "agent_policy" });
    expect(d.verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_policy" });
  });

  test("a mcp_action lockoff: nothing is approved", () => {
    allow("github_pr_merge");
    fixture.policyOff = new Set(["mcp_action"]);
    expect(door().verdict("github.pr.merge")).toEqual({ kind: "denied", class: "agent_policy" });
  });
});

describe("per-call re-read: each change alone flips an approved verdict on the next call, with no restart", () => {
  const approved = { kind: "proposable", basis: "approved" } as const;
  const approvedBound = { kind: "proposable", basis: "approved", boundInput: true } as const;
  test.each([
    ["the V83 row is removed", () => removeModelWriteEnablement(fixture.db, "github")],
    [
      "the shared wave is lowered below the row's",
      () => setModelWriteEnablement(fixture.db, "github", 2, 2, []),
    ],
    ["the door approval is removed", () => removeDoorApprovals(fixture.db, "github", "agent")],
    [
      "the approval is suspended",
      () =>
        markDoorToolSuspended(
          fixture.db,
          "agent",
          "github",
          "github_pr_merge",
          approvedSha("github_pr_merge"),
          null,
          3,
        ),
    ],
    ["mcp_action is locked off", () => fixture.policyOff.add("mcp_action")],
    [
      "connector_write_model_access is locked off",
      () => fixture.policyOff.add("connector_write_model_access"),
    ],
  ])("%s", (_n, change) => {
    allow("github_pr_merge");
    const d = door();
    expect(d.verdict("github.pr.merge")).toEqual(approved);
    change();
    expect(d.verdict("github.pr.merge")).not.toEqual(approved);
  });

  function approvedSha(toolId: string): string {
    return getDoorApproval(fixture.db, "agent", "github", toolId)?.definitionSha256 as string;
  }

  test("the last Terraform directory removed", () => {
    allow("iac_terraform_apply");
    setIacGrants(fixture.db, { workdirs: ["/w"], clouds: [], regions: [], net: [] }, 1);
    const d = door();
    expect(d.verdict("iac.terraform.apply")).toEqual(approvedBound);
    removeIacGrants(fixture.db);
    expect(d.verdict("iac.terraform.apply")).toEqual({ kind: "denied", class: "agent_no_scope" });
  });

  test("the last Kubernetes pair removed", () => {
    const row = ROW("k8s_manifest_apply");
    allow("k8s_manifest_apply");
    setK8sGrants(
      fixture.db,
      [{ context: "c", namespace: "n", server: "h:1", credentialForm: "token" } as never],
      1,
    );
    const d = door();
    expect(d.verdict(row.actionType)).toEqual(approvedBound);
    removeK8sGrants(fixture.db);
    expect(d.verdict(row.actionType)).toEqual({ kind: "denied", class: "agent_no_scope" });
  });

  test("the Obsidian model-door approval removed", () => {
    allow(OBSIDIAN_APPEND_TOOL_ID);
    setModelWriteEnablement(fixture.db, "obsidian", 4, 1, [OBSIDIAN_APPEND_TOOL_ID]);
    const d = door();
    expect(d.verdict(ROW(OBSIDIAN_APPEND_TOOL_ID).actionType)).toEqual(approved);
    setModelWriteEnablement(fixture.db, "obsidian", 4, 2, []);
    // Withdrawn model-door approval: no longer `approved`, and not a suspension (AD3b: no fallback).
    expect(d.verdict(ROW(OBSIDIAN_APPEND_TOOL_ID).actionType).kind).toBe("denied");
  });
});

describe("refusal", () => {
  const refuse = (d: AgentDoor, type: string, input: Record<string, unknown>) =>
    d.refusal(type, input, "approved");

  test("a user-MCP type has no destination here, on the approved basis or none", () => {
    expect(door().refusal("mcp_x.do_it", { a: 1 }, undefined)).toBeUndefined();
    expect(door().refusal("mcp_x.do_it", { a: 1 }, "approved")).toBeUndefined();
  });

  test("the approved basis runs the model door's refusals", () => {
    const d = door();
    expect(refuse(d, "slack.message.post", { channel: "C1", text: "<!here> hi" })).toBe(
      BROADCAST_MENTION_REFUSAL,
    );
    expect(
      refuse(d, "gitlab.issue.note.create", { projectPath: "g/r", issueIid: 1, body: "/close" }),
    ).toBe(GITLAB_QUICK_ACTION_REFUSAL);
    expect(
      refuse(d, "gitlab.issue.labels.add", {
        projectPath: "g/r",
        issueIid: 7,
        labels: ["prio::high"],
      }),
    ).toBe(GITLAB_SCOPED_LABEL_REFUSAL);
    expect(
      refuse(d, "github.file.commit", {
        owner: "o",
        repo: "r",
        branch: "main",
        message: "m",
        files: [{ path: ".github/workflows/x.yml", content: "x" }],
      }),
    ).toBe(COMMIT_PATH_REFUSAL);
    expect(
      refuse(d, "github.issue.comment.create", {
        owner: "o",
        repo: "r",
        issueNumber: 1,
        body: "fine",
      }),
    ).toBeUndefined();
  });

  test("a Linear assigneeId is not refused by the door itself (the executor's before-state guard decides)", () => {
    const d = door();
    expect(refuse(d, "linear.issue.update", { issueId: "i", assigneeId: "u" })).toBeUndefined();
  });

  test("a Notion page write aimed at the KB destination is refused, as is a broadcast mention", () => {
    fixture.kb = { notion: { databaseId: "1a2b3c4d5e6f7a8b9c0d112233445566" } };
    const d = door();
    expect(
      refuse(d, "notion.page.create", {
        parentPageId: "1a2b3c4d5e6f7a8b9c0d112233445566",
        title: "t",
      }),
    ).toBe(KNOWLEDGE_BASE_REFUSAL);
    expect(refuse(d, "slack.message.post", { channel: "C1", text: "<!here>" })).toBe(
      BROADCAST_MENTION_REFUSAL,
    );
  });

  test("a ChatOps channel post is refused, and a throwing policy accessor refuses a ChatOps post", () => {
    fixture.chatopsPolicy = {
      channels: new Map([["C0123ABCD", { namespace: "ns", unmapped: "refuse", notify: [] }]]),
      ownership: new Map(),
    } as never;
    const d = door();
    expect(refuse(d, "slack.message.post", { channel: "C0123ABCD", text: "hi" })).toBe(
      CHATOPS_CHANNEL_REFUSAL,
    );
    fixture.chatopsPolicy = undefined;
    fixture.policyThrows = true;
    expect(refuse(door(), "slack.message.post", { channel: "C0123ABCD", text: "hi" })).toBe(
      CHATOPS_CHANNEL_REFUSAL,
    );
  });

  test("a throwing KB accessor propagates, so the gate refuses a KB-capable row", () => {
    fixture.kbThrows = true;
    const d = door();
    expect(() => refuse(d, "notion.page.create", { parentPageId: "ffff", title: "t" })).toThrow();
  });
});

describe("verdict: the remaining denial classes and the scope facts", () => {
  test("a type two rows share with no tie-break is unroutable", () => {
    const base = ROW("github_issue_create");
    const a = { ...base, toolId: "fake_a", actionType: "fake.thing" };
    const b = { ...base, toolId: "fake_b", actionType: "fake.thing" };
    const d = door({ rows: [a, b] });
    expect(d.verdict("fake.thing")).toEqual({ kind: "denied", class: "agent_unroutable" });
  });

  test("an enabled row with no template is not offerable", () => {
    const { preview: _drop, ...rest } = ROW("github_issue_create");
    const bare: ConnectorWriteRow = { ...rest, toolId: "fake_bare", actionType: "fake.bare" };
    raiseWriteEnablementWave(fixture.db, "fake", 3, 1);
    expect(door({ rows: [bare] }).verdict("fake.bare")).toEqual({
      kind: "denied",
      class: "agent_not_offerable",
    });
  });

  test("a scope-gated write whose credential lacks its scope is denied no_scope; a throwing scope reader makes no claim", () => {
    allow("gmail_thread_archive");
    const lacking = door({ grantedScopes: () => ({ gmail: "x" }) });
    expect(lacking.verdict("gmail.thread.archive")).toEqual({
      kind: "denied",
      class: "agent_no_scope",
    });
    const throwing = door({
      grantedScopes: () => {
        throw new Error("vault");
      },
    });
    expect(throwing.verdict("gmail.thread.archive")).toEqual({
      kind: "proposable",
      basis: "approved",
    });
  });

  test("a grant read that throws counts as no grant (fail closed)", () => {
    allow("iac_terraform_apply");
    fixture.db.run("DROP TABLE connector_write_iac_grant");
    expect(door().verdict("iac.terraform.apply")).toEqual({
      kind: "denied",
      class: "agent_no_scope",
    });
  });
});
