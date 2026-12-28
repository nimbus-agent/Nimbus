import { describe, expect, test } from "bun:test";

import {
  getModelWriteEnablement,
  setModelWriteEnablement,
  writesEnabledBy,
} from "../connectors/connector-writes/enablement-store.ts";
import { isModelOfferableRow } from "../connectors/connector-writes/model-offerable.ts";
import { row, withPreview } from "../connectors/connector-writes/types.ts";
import { dbRun } from "../db/write.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import {
  handleConnectorWritesEnable,
  handleConnectorWritesStatus,
  type ModelWritesDeps,
} from "./connector-rpc-handlers/model-writes.ts";
import {
  OPEN,
  type Policy,
  refusal,
  setupConnectorRpcModelWritesTests,
} from "./testing/connector-rpc-model-writes.test-helpers.ts";

const fixture = setupConnectorRpcModelWritesTests();
const { executor, call } = fixture;

const LOCKED: Policy = { capabilitiesDisabled: new Set(["connector_write_model_access"]) };

describe("connector.writesEnable", () => {
  test("an approved enable writes the row; the prompt names every write and the fixed sentence", async () => {
    const prompts: string[] = [];
    const out = await call(
      "connector.writesEnable",
      { service: "github", wave: 3 },
      { exec: executor(true, prompts) },
    );
    const expected = writesEnabledBy("github", 3);
    expect(out).toEqual({ service: "github", maxWave: 3, writes: expected.length });
    expect(getModelWriteEnablement(fixture.db, "github")?.maxWave).toBe(3);
    expect(prompts).toHaveLength(1);
    const p = prompts[0] ?? "";
    expect(p).toContain("Service: github");
    expect(p).toContain("Up to wave: 3");
    // B1's comment, B2's four issue writes, C1's pull request close, C2's branch and pull request create and update, and connectors 0.19.0's three issue writes and the review: the owner approves all thirteen.
    for (const r of expected) {
      const tag = isModelOfferableRow(r) ? "(new: offered after you approve)" : "(not offered yet)";
      expect(p).toContain(`${r.toolId}  ${r.actionType}  wave ${r.wave}  ${tag}`);
    }
    expect(expected.filter(isModelOfferableRow).map((r) => r.toolId)).toEqual([
      "github_issue_create",
      "github_issue_comment_create",
      "github_issue_labels_add",
      "github_issue_assignees_add",
      "github_issue_state_set",
      "github_issue_labels_remove",
      "github_issue_assignees_remove",
      "github_issue_update",
      "github_pr_close",
      "github_branch_create",
      "github_pr_create",
      "github_pr_update",
      "github_pr_review_create",
    ]);
    expect(p).toContain("Each call will still ask you before it runs.");
  });

  test("the wave defaults to 3, and a re-enable with another wave replaces the row (O4)", async () => {
    await call("connector.writesEnable", { service: "github" }, { exec: executor(true) });
    expect(getModelWriteEnablement(fixture.db, "github")?.maxWave).toBe(3);
    const prompts: string[] = [];
    await call(
      "connector.writesEnable",
      { service: "github", wave: 2 },
      { exec: executor(true, prompts) },
    );
    expect(prompts).toHaveLength(1);
    expect(getModelWriteEnablement(fixture.db, "github")?.maxWave).toBe(2);
  });

  test("a declined enable writes nothing and says so", async () => {
    const msg = await refusal(
      call("connector.writesEnable", { service: "github" }, { exec: executor(false) }),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_DECLINED");
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
  });

  test("the gate decision is audited", async () => {
    await call("connector.writesEnable", { service: "github" }, { exec: executor(true) });
    const rows = fixture.db
      .query("SELECT action_type FROM audit_log WHERE action_type = 'connector.writes.enable'")
      .all();
    expect(rows.length).toBeGreaterThan(0);
  });

  test("a policy that forbids it refuses BEFORE any prompt, read live on every call", async () => {
    const prompts: string[] = [];
    let locked = false;
    const policy = () => (locked ? LOCKED : OPEN);
    const exec = executor(true, prompts);
    await call("connector.writesEnable", { service: "github" }, { exec, policy });
    locked = true; // applied after boot
    const msg = await refusal(
      call("connector.writesEnable", { service: "github" }, { exec, policy }),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_POLICY");
    expect(prompts).toHaveLength(1);
  });

  test("an absent policy fails closed", async () => {
    const prompts: string[] = [];
    const msg = await refusal(
      call(
        "connector.writesEnable",
        { service: "github" },
        { exec: executor(true, prompts), policy: () => undefined },
      ),
    );
    expect(msg).toContain("ERR_CONNECTOR_WRITES_POLICY");
    expect(prompts).toHaveLength(0);
  });

  test("bad waves and unknown services are refused before any prompt", async () => {
    const prompts: string[] = [];
    const exec = executor(true, prompts);
    for (const wave of [5, 1, "abc", "3", 2.5, null]) {
      await refusal(call("connector.writesEnable", { service: "github", wave }, { exec }));
    }
    for (const service of ["mcp_x", "ext_y", "email", "", 7, undefined]) {
      const msg = await refusal(call("connector.writesEnable", { service }, { exec }));
      expect(msg).toContain("ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE");
    }
    expect(prompts).toHaveLength(0);
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
  });

  test("it requires a toolExecutor", async () => {
    const msg = await refusal(call("connector.writesEnable", { service: "github" }));
    expect(msg).toBe("connector.writesEnable requires a toolExecutor");
  });
});

describe("connector.writesDisable and writesStatus", () => {
  test("disable needs no approval, is idempotent, and works under a locked policy", async () => {
    await call("connector.writesEnable", { service: "github" }, { exec: executor(true) });
    const policy = () => LOCKED;
    expect(await call("connector.writesDisable", { service: "github" }, { policy })).toEqual({
      removed: true,
    });
    expect(await call("connector.writesDisable", { service: "github" }, { policy })).toEqual({
      removed: false,
    });
  });

  test("disable refuses a missing or empty service", async () => {
    for (const service of [undefined, "", 42]) {
      expect(await refusal(call("connector.writesDisable", { service }))).toContain(
        "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE",
      );
    }
  });

  test("status lists every eligible service, sorted, with policyAllows", async () => {
    await call("connector.writesEnable", { service: "github", wave: 2 }, { exec: executor(true) });
    const s = (await call("connector.writesStatus", {})) as {
      policyAllows: boolean;
      services: Array<{ service: string; enabled: boolean; maxWave?: number; writes: number }>;
    };
    expect(s.policyAllows).toBe(true);
    const names = s.services.map((x) => x.service);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(names).toContain("kubernetes");
    expect(s.services.find((x) => x.service === "github")).toMatchObject({
      enabled: true,
      maxWave: 2,
    });
    expect(s.services.find((x) => x.service === "kubernetes")?.enabled).toBe(false);
    // Since D1 argocd's two wave-4 writes are offerable, but not enabled: both await approval.
    expect(s.services.find((x) => x.service === "argocd")).toMatchObject({
      enabled: false,
      writes: 2,
      offerable: 0,
      awaitingApproval: 2,
    });
    // The approved enable covered the nine offerable wave-2 github writes (B1, B2, and 0.19.0's four).
    expect(s.services.find((x) => x.service === "github")).toMatchObject({
      offerable: 9,
      awaitingApproval: 0,
    });
    const locked = (await call("connector.writesStatus", {}, { policy: () => undefined })) as {
      policyAllows: boolean;
    };
    expect(locked.policyAllows).toBe(false);
  });
});

describe("the approved set (V84): synthetic templated rows through the handlers' rows seam", () => {
  // No real wave-2/3 row has a template yet, so only synthetic rows can be offerable here.
  const T = { target: "{name}", summary: "s", fields: [] };
  const SYNC = withPreview(row("argocd_app_sync", "argocd.app.sync", "write", 2), T);
  const ROLLBACK = withPreview(row("argocd_app_rollback", "argocd.app.rollback", "write", 3), T);
  const BARE = row("argocd_app_delete", "argocd.app.delete", "write", 2);
  const ROWS = [SYNC, ROLLBACK, BARE];

  function deps(exec?: ToolExecutor): ModelWritesDeps {
    return {
      db: fixture.db,
      toolExecutor: exec,
      getEnforcedPolicy: () => OPEN,
      now: () => 5,
      rows: ROWS,
    };
  }

  type Status = {
    services: Array<{ service: string; offerable: number; awaitingApproval: number }>;
  };

  test("a pre-V84 opt-in offers nothing; status names the writes awaiting approval", () => {
    dbRun(
      fixture.db,
      "INSERT INTO connector_write_enablement (service, max_wave, enabled_at) VALUES ('argocd', 3, 1)",
    );
    const s = handleConnectorWritesStatus(deps()) as Status;
    expect(s.services.find((x) => x.service === "argocd")).toMatchObject({
      offerable: 0,
      awaitingApproval: 2,
    });
  });

  test("enable marks each write by state and stores exactly the offerable ids it listed", async () => {
    // An earlier opt-in approved only the sync.
    setModelWriteEnablement(fixture.db, "argocd", 2, 1, ["argocd_app_sync"]);
    const prompts: string[] = [];
    await handleConnectorWritesEnable(
      { service: "argocd", wave: 3 },
      deps(executor(true, prompts)),
    );
    const p = prompts[0] ?? "";
    expect(p).toContain("argocd_app_sync  argocd.app.sync  wave 2  (offered to the model)");
    expect(p).toContain(
      "argocd_app_rollback  argocd.app.rollback  wave 3  (new: offered after you approve)",
    );
    expect(p).toContain("argocd_app_delete  argocd.app.delete  wave 2  (not offered yet)");
    expect(getModelWriteEnablement(fixture.db, "argocd")?.approvedToolIds).toEqual(
      new Set(["argocd_app_rollback", "argocd_app_sync"]),
    );
    // Stored sorted.
    expect(
      fixture.db.query("SELECT approved_tool_ids FROM connector_write_enablement").get(),
    ).toEqual({
      approved_tool_ids: '["argocd_app_rollback","argocd_app_sync"]',
    });
    const s = handleConnectorWritesStatus(deps()) as Status;
    expect(s.services.find((x) => x.service === "argocd")).toMatchObject({
      offerable: 2,
      awaitingApproval: 0,
    });
  });

  test("a declined re-enable leaves the earlier approved set untouched", async () => {
    setModelWriteEnablement(fixture.db, "argocd", 2, 1, ["argocd_app_sync"]);
    await refusal(
      handleConnectorWritesEnable({ service: "argocd", wave: 3 }, deps(executor(false))),
    );
    expect([...(getModelWriteEnablement(fixture.db, "argocd")?.approvedToolIds ?? [])]).toEqual([
      "argocd_app_sync",
    ]);
  });
});

describe("C0: a templated send is never offered or approved (OR-W34-1)", () => {
  const T = { target: "{to}", summary: "s", fields: [] };
  const SEND = withPreview(row("gmail_message_send", "gmail.message.send", "mesh", 2), T);
  const DRAFT = withPreview(row("gmail_draft_create", "gmail.draft.create", "mesh", 2), T);

  test("enable lists the send as not offered and never stores it as approved", async () => {
    const prompts: string[] = [];
    await handleConnectorWritesEnable(
      { service: "gmail", wave: 3 },
      {
        db: fixture.db,
        toolExecutor: executor(true, prompts),
        getEnforcedPolicy: () => OPEN,
        now: () => 5,
        rows: [SEND, DRAFT],
      },
    );
    const p = prompts[0] ?? "";
    expect(p).toContain("gmail_message_send  gmail.message.send  wave 2  (not offered yet)");
    expect(p).toContain(
      "gmail_draft_create  gmail.draft.create  wave 2  (new: offered after you approve)",
    );
    expect(getModelWriteEnablement(fixture.db, "gmail")?.approvedToolIds).toEqual(
      new Set(["gmail_draft_create"]),
    );
  });
});

describe("D1: the Wave 4 writes are new to an earlier opt-in until it is re-run at --wave 4", () => {
  type Write = { toolId: string; wave: number; offerable: boolean; state: string };

  test("an opt-in at wave 3 offers none of Argo CD's two Wave 4 writes; enabling at wave 4 lists them as new, and approving offers them by name", async () => {
    await call("connector.writesEnable", { service: "argocd", wave: 3 }, { exec: executor(true) });
    expect(getModelWriteEnablement(fixture.db, "argocd")?.approvedToolIds.size).toBe(0);
    const prompts: string[] = [];
    await call(
      "connector.writesEnable",
      { service: "argocd", wave: 4 },
      { exec: executor(true, prompts) },
    );
    expect(prompts[0]).toContain("argocd_app_sync");
    expect(prompts[0]).toContain("(new: offered after you approve)");
    const e = getModelWriteEnablement(fixture.db, "argocd");
    expect(e?.maxWave).toBe(4);
    expect([...(e?.approvedToolIds ?? [])].sort((a, b) => a.localeCompare(b))).toEqual([
      "argocd_app_rollback",
      "argocd_app_sync",
    ]);
  });

  test("the enable payload marks each Wave 4 write newly_offerable on a first approval and already_approved on a re-run; the Bitbucket merge is never offerable", async () => {
    const seen: Array<{ writes: Write[] }> = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
      },
      fixture.localIndex,
      { dispatch: async () => ({}) },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    const original = exec.gate.bind(exec);
    exec.gate = async (action) => {
      seen.push(action.payload as { writes: Write[] });
      return original(action);
    };
    await call("connector.writesEnable", { service: "jenkins", wave: 4 }, { exec });
    await call("connector.writesEnable", { service: "jenkins", wave: 4 }, { exec });
    expect(seen[0]?.writes.map((w) => [w.toolId, w.wave, w.state])).toEqual([
      ["jenkins_build_trigger", 4, "newly_offerable"],
      ["jenkins_build_abort", 4, "newly_offerable"],
    ]);
    expect(seen[1]?.writes.map((w) => w.state)).toEqual(["already_approved", "already_approved"]);

    await call("connector.writesEnable", { service: "bitbucket", wave: 4 }, { exec });
    const bb = seen[2]?.writes ?? [];
    expect(bb).toHaveLength(2); // the merge and (connectors PR 106) the Wave 2 comment
    expect(bb.find((w) => w.toolId === "bitbucket_pr_merge")).toMatchObject({
      offerable: false,
      state: "not_offerable",
    });
    expect(bb.find((w) => w.toolId === "bitbucket_pr_comment_create")?.offerable).toBe(true);
    const approved = getModelWriteEnablement(fixture.db, "bitbucket")?.approvedToolIds;
    expect(approved?.has("bitbucket_pr_comment_create")).toBe(true);
    expect(approved?.has("bitbucket_pr_merge")).toBe(false);
  });

  test("status counts: Jenkins at wave 3 has 0 offerable and 2 awaiting; at wave 4, approved, 2 offerable", async () => {
    type Status = {
      services: Array<{
        service: string;
        offerable: number;
        awaitingApproval: number;
        writes: number;
      }>;
    };
    await call("connector.writesEnable", { service: "jenkins", wave: 3 }, { exec: executor(true) });
    let s = (await call("connector.writesStatus", {})) as Status;
    expect(s.services.find((x) => x.service === "jenkins")).toMatchObject({
      writes: 0,
      offerable: 0,
      awaitingApproval: 0,
    });
    await call("connector.writesEnable", { service: "jenkins", wave: 4 }, { exec: executor(true) });
    s = (await call("connector.writesStatus", {})) as Status;
    expect(s.services.find((x) => x.service === "jenkins")).toMatchObject({
      writes: 2,
      offerable: 2,
      awaitingApproval: 0,
    });
  });
});
