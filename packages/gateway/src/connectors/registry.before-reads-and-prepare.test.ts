import { describe, expect, test } from "bun:test";
import type { PlannedAction } from "../engine/types.ts";
import { DEPLOY_MOBILE_ROWS } from "./connector-writes/deploy-mobile.ts";
import { createConnectorDispatcher, type McpToolListingClient } from "./registry.ts";

describe("createConnectorDispatcher — a before-state read dispatches only a read of its own service (spec § 5.4)", () => {
  /** Every tool a test map holds, each recording that it ran. */
  function mapOf(keys: readonly string[]) {
    const ran: string[] = [];
    const tools: Record<string, { execute: (input: unknown) => Promise<unknown> }> = {};
    for (const k of keys) {
      tools[k] = {
        execute: async () => {
          ran.push(k);
          return { from: k };
        },
      };
    }
    const client: McpToolListingClient = { listTools: async () => tools };
    return { d: createConnectorDispatcher(client), ran };
  }
  const read = (type: string, mcpToolId: string): PlannedAction => ({
    type,
    payload: { mcpToolId, input: { issueKey: "NIM-1" } },
  });

  test("the control: a read tool of its own service dispatches", async () => {
    const { d, ran } = mapOf(["jira_jira_issue_get"]);
    await expect(d.dispatch(read("jira.before.read", "jira_jira_issue_get"))).resolves.toEqual({
      from: "jira_jira_issue_get",
    });
    expect(ran).toEqual(["jira_jira_issue_get"]);
  });

  test("a write key under a before-read type throws and runs nothing", async () => {
    const { d, ran } = mapOf(["jira_jira_issue_update", "jira_jira_comment_add"]);
    for (const key of ["jira_jira_issue_update", "jira_jira_comment_add"]) {
      await expect(d.dispatch(read("jira.before.read", key))).rejects.toThrow(
        `ERR_BEFORE_READ_NOT_A_READ: action type "jira.before.read" may not dispatch tool "${key}"`,
      );
    }
    expect(ran).toEqual([]);
  });

  test("a non-read verb (and the bare-id spelling) is refused too", async () => {
    const { d, ran } = mapOf(["jira_jira_issue_frobnicate"]);
    await expect(d.dispatch(read("jira.before.read", "jira_issue_frobnicate"))).rejects.toThrow(
      "ERR_BEFORE_READ_NOT_A_READ",
    );
    expect(ran).toEqual([]);
  });

  test("a read of ANOTHER connector is refused: ERR_BEFORE_READ_SERVICE_MISMATCH", async () => {
    const { d, ran } = mapOf(["github_github_issue_get", "github_actions_gha_run_get"]);
    await expect(d.dispatch(read("jira.before.read", "github_github_issue_get"))).rejects.toThrow(
      `ERR_BEFORE_READ_SERVICE_MISMATCH: action type "jira.before.read" may not dispatch tool "github_github_issue_get"`,
    );
    // A sibling server whose name extends the service's is another service.
    await expect(
      d.dispatch(read("github.before.read", "github_actions_gha_run_get")),
    ).rejects.toThrow("ERR_BEFORE_READ_SERVICE_MISMATCH");
    expect(ran).toEqual([]);
  });

  // D3b: every reader of the seven deploy and mobile rows (the two _latest reads included, which
  // only EXTRA_READ_TOOL_IDS makes reads) dispatches under its own service's before.read type,
  // and the row's own write does not.
  test("D3b: each reader of the deploy and mobile rows dispatches under its own service; its write does not", async () => {
    for (const r of DEPLOY_MOBILE_ROWS) {
      const service = r.actionType.slice(0, r.actionType.indexOf("."));
      const reads = [r.before?.tool, r.before?.also?.tool].filter(
        (t): t is string => t !== undefined,
      );
      expect(reads.length, r.toolId).toBeGreaterThan(0);
      for (const tool of reads) {
        const key = `${service}_${tool}`;
        const { d, ran } = mapOf([key]);
        await d.dispatch(read(`${service}.before.read`, key));
        expect(ran, key).toEqual([key]);
      }
      const writeKey = `${service}_${r.toolId}`;
      const { d, ran } = mapOf([writeKey]);
      await expect(d.dispatch(read(`${service}.before.read`, writeKey))).rejects.toThrow(
        "ERR_BEFORE_READ_NOT_A_READ",
      );
      expect(ran).toEqual([]);
    }
  });

  test("IC6: a runbook read (<service>.runbook.read) is held to the same rule", async () => {
    const { d, ran } = mapOf([
      "jira_jira_issue_get",
      "jira_jira_issue_update",
      "jira_jira_issue_frobnicate",
      "github_github_issue_get",
    ]);
    await expect(d.dispatch(read("jira.runbook.read", "jira_jira_issue_get"))).resolves.toEqual({
      from: "jira_jira_issue_get",
    });
    await expect(d.dispatch(read("jira.runbook.read", "jira_jira_issue_update"))).rejects.toThrow(
      `ERR_BEFORE_READ_NOT_A_READ: action type "jira.runbook.read" may not dispatch tool "jira_jira_issue_update"`,
    );
    await expect(
      d.dispatch(read("jira.runbook.read", "jira_jira_issue_frobnicate")),
    ).rejects.toThrow("ERR_BEFORE_READ_NOT_A_READ");
    await expect(d.dispatch(read("jira.runbook.read", "github_github_issue_get"))).rejects.toThrow(
      "ERR_BEFORE_READ_SERVICE_MISMATCH",
    );
    expect(ran).toEqual(["jira_jira_issue_get"]);
  });

  test("the same keys under an ordinary type are untouched by the guard", async () => {
    const { d, ran } = mapOf(["jira_jira_issue_update"]);
    await d.dispatch(read("jira.issue.update", "jira_jira_issue_update"));
    expect(ran).toEqual(["jira_jira_issue_update"]);
  });
});

describe("createConnectorDispatcher — a prepare tool runs only inside the prepare step, and only its own service's (I54)", () => {
  const IDS = new Set(["synth_plan"]);
  function mapOf(keys: readonly string[]) {
    const ran: string[] = [];
    const tools: Record<string, { execute: (input: unknown) => Promise<unknown> }> = {};
    for (const k of keys) {
      tools[k] = {
        execute: async () => {
          ran.push(k);
          return { from: k };
        },
      };
    }
    const client: McpToolListingClient = { listTools: async () => tools };
    return { d: createConnectorDispatcher(client, { prepareToolIds: IDS }), ran };
  }
  const call = (type: string, mcpToolId: string): PlannedAction => ({
    type,
    payload: { mcpToolId, input: { dir: "prod" } },
  });

  test("the control: a prepare tool of its own service dispatches under its prepare type", async () => {
    const { d, ran } = mapOf(["iac_synth_plan"]);
    await expect(d.dispatch(call("iac.write.prepare", "iac_synth_plan"))).resolves.toEqual({
      from: "iac_synth_plan",
    });
    expect(ran).toEqual(["iac_synth_plan"]);
  });

  test("a prepare tool under any other action type is ERR_PREPARE_OUTSIDE_STEP and runs nothing", async () => {
    const { d, ran } = mapOf(["iac_synth_plan"]);
    for (const type of ["iac.terraform.apply", "search.run", "iac.plan"]) {
      await expect(d.dispatch(call(type, "iac_synth_plan"))).rejects.toThrow(
        `ERR_PREPARE_OUTSIDE_STEP: action type ${JSON.stringify(type)} may not dispatch tool "iac_synth_plan"`,
      );
    }
    expect(ran).toEqual([]);
  });

  test("a prepare type resolving to ANOTHER service's tool is ERR_PREPARE_SERVICE_MISMATCH", async () => {
    const { d, ran } = mapOf(["github_github_issue_get", "github_synth_plan"]);
    await expect(d.dispatch(call("iac.write.prepare", "github_github_issue_get"))).rejects.toThrow(
      "ERR_PREPARE_SERVICE_MISMATCH",
    );
    await expect(d.dispatch(call("iac.write.prepare", "github_synth_plan"))).rejects.toThrow(
      "ERR_PREPARE_SERVICE_MISMATCH",
    );
    expect(ran).toEqual([]);
  });

  test("a prepare type resolving to a read, a write, or an undeclared tool is ERR_PREPARE_NOT_A_PREPARE_TOOL", async () => {
    const { d, ran } = mapOf(["iac_iac_terraform_plan", "iac_iac_terraform_apply", "iac_other"]);
    for (const key of ["iac_iac_terraform_plan", "iac_iac_terraform_apply", "iac_other"]) {
      await expect(d.dispatch(call("iac.write.prepare", key))).rejects.toThrow(
        "ERR_PREPARE_NOT_A_PREPARE_TOOL",
      );
    }
    expect(ran).toEqual([]);
  });

  test("a prepare type naming a connector WRITE that is also (wrongly) declared as a prepare tool is refused", async () => {
    const client: McpToolListingClient = {
      listTools: async () => ({ iac_iac_terraform_apply: { execute: async () => "ran" } }),
    };
    const d = createConnectorDispatcher(client, {
      prepareToolIds: new Set(["iac_terraform_apply"]),
    });
    await expect(d.dispatch(call("iac.write.prepare", "iac_iac_terraform_apply"))).rejects.toThrow(
      "ERR_PREPARE_NOT_A_PREPARE_TOOL",
    );
  });

  test("with the production (empty) set, ordinary types are untouched", async () => {
    const client: McpToolListingClient = {
      listTools: async () => ({ jira_jira_issue_update: { execute: async () => "ok" } }),
    };
    const d = createConnectorDispatcher(client);
    await expect(d.dispatch(call("jira.issue.update", "jira_jira_issue_update"))).resolves.toBe(
      "ok",
    );
    await expect(d.dispatch(call("jira.write.prepare", "jira_jira_issue_update"))).rejects.toThrow(
      "ERR_PREPARE_NOT_A_PREPARE_TOOL",
    );
  });
});

describe("the dispatcher and the REAL commit prepare tools (D1c, I54)", () => {
  const listing = (keys: readonly string[]) => {
    const ran: string[] = [];
    const tools: Record<string, { execute: (input: unknown) => Promise<unknown> }> = {};
    for (const k of keys) {
      tools[k] = {
        execute: async () => {
          ran.push(k);
          return { headSha: "x" };
        },
      };
    }
    const client: McpToolListingClient = { listTools: async () => tools };
    return { d: createConnectorDispatcher(client), ran };
  };
  const call = (type: string, mcpToolId: string): PlannedAction => ({
    type,
    payload: { mcpToolId, input: {} },
  });

  test("the control: each real prepare tool dispatches under its own service's prepare type", async () => {
    const { d, ran } = listing(["github_github_commit_prepare", "gitlab_gitlab_commit_prepare"]);
    await d.dispatch(call("github.write.prepare", "github_github_commit_prepare"));
    await d.dispatch(call("gitlab.write.prepare", "gitlab_gitlab_commit_prepare"));
    expect(ran).toEqual(["github_github_commit_prepare", "gitlab_gitlab_commit_prepare"]);
  });

  test("under a write or read action type a real prepare tool is ERR_PREPARE_OUTSIDE_STEP and runs nothing", async () => {
    const { d, ran } = listing(["github_github_commit_prepare", "gitlab_gitlab_commit_prepare"]);
    const cases: Array<[string, string]> = [
      ["github.file.commit", "github_github_commit_prepare"],
      ["gitlab.commit.create", "gitlab_gitlab_commit_prepare"],
      ["github.issue.get", "github_github_commit_prepare"],
      ["search.run", "gitlab_gitlab_commit_prepare"],
    ];
    for (const [type, key] of cases) {
      await expect(d.dispatch(call(type, key))).rejects.toThrow("ERR_PREPARE_OUTSIDE_STEP");
    }
    expect(ran).toEqual([]);
  });

  test("a before-state read cannot reach a prepare tool either (it is not a read verb)", async () => {
    const { d, ran } = listing(["github_github_commit_prepare"]);
    await expect(
      d.dispatch(call("github.before.read", "github_github_commit_prepare")),
    ).rejects.toThrow("ERR_BEFORE_READ_NOT_A_READ");
    expect(ran).toEqual([]);
  });

  test("github.write.prepare resolving to gitlab_commit_prepare is ERR_PREPARE_SERVICE_MISMATCH", async () => {
    const { d, ran } = listing(["gitlab_gitlab_commit_prepare", "github_github_commit_prepare"]);
    await expect(
      d.dispatch(call("github.write.prepare", "gitlab_gitlab_commit_prepare")),
    ).rejects.toThrow("ERR_PREPARE_SERVICE_MISMATCH");
    await expect(
      d.dispatch(call("gitlab.write.prepare", "github_github_commit_prepare")),
    ).rejects.toThrow("ERR_PREPARE_SERVICE_MISMATCH");
    expect(ran).toEqual([]);
  });

  test("a prepare type never reaches the plain files read or the write", async () => {
    const { d, ran } = listing(["github_github_files_get", "github_github_file_commit"]);
    for (const key of ["github_github_files_get", "github_github_file_commit"]) {
      await expect(d.dispatch(call("github.write.prepare", key))).rejects.toThrow(
        "ERR_PREPARE_NOT_A_PREPARE_TOOL",
      );
    }
    expect(ran).toEqual([]);
  });
});
