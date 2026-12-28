import { describe, expect, test } from "bun:test";
import {
  checkBeforeStateRead,
  RULE_ANCHORS,
} from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirConcat, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { isConnectorWriteToolId } from "../connectors/connector-write-registry.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import { serviceOf } from "../engine/service-of.ts";

describe("I53 — a first-party connector write reaches the model only through the owner-turn door", () => {
  test("D1 (source): isModelOfferableRow checks the never-offered set first and needs a before reader or a bound write AND a confirm target for every Wave 4 row", async () => {
    const src = stripComments(
      await read("packages/gateway/src/connectors/connector-writes/model-offerable.ts"),
    );
    const body = src.slice(src.indexOf("export function isModelOfferableRow("));
    expect(body.indexOf("MODEL_NEVER_OFFERED_TOOL_IDS.has(row.toolId)")).toBeGreaterThan(-1);
    expect(body.indexOf("MODEL_NEVER_OFFERED_TOOL_IDS.has(row.toolId)")).toBeLessThan(
      body.indexOf("row.preview !== undefined"),
    );
    expect(body.replaceAll(/\s+/g, " ")).toContain(
      "row.preview !== undefined && (row.wave < 4 || ((row.before !== undefined || row.bound !== undefined) && row.confirm !== undefined))",
    );
  });

  test("D1: every model-offerable Wave 4 row has a reader the before-read dispatcher accepts (a read of its own connector), and a connector write is never one", async () => {
    const { isModelOfferableRow } = await import(
      "../connectors/connector-writes/model-offerable.ts"
    );
    const { isReadOnlyToolId } = await import("../share/read-tool-registry.ts");
    const offeredWave4 = CONNECTOR_WRITE_ROWS.filter((r) => r.wave === 4 && isModelOfferableRow(r));
    // 28 through a before-state (D1, and the 0.20.0 Calendar delete), the two bound commits (D1c), the Terraform apply
    // and CloudFormation deploy (D2) through a prepare step, the seven deploy-trigger and mobile-release
    // writes (D3b), the Kubernetes restart and scale (D3c), the six 0.28.0 AWS cost updates and deletes and
    // the 0.29.0 Azure, 0.30.0 GCP, 0.31.0 Vantage, 0.32.0 Kubecost, 0.33.0 CloudZero and 0.36.0 Datadog, CloudHealth and
    // Flexera budget updates and deletes through a before-state,
    // and the Kubernetes apply (D3a) through a prepare step; the destroy is bound but never offered.
    expect(offeredWave4).toHaveLength(64);
    expect(offeredWave4.filter((r) => r.bound !== undefined).map((r) => r.toolId)).toEqual([
      "github_file_commit",
      "gitlab_commit_create",
      "iac_terraform_apply",
      "iac_cloudformation_deploy",
      "k8s_manifest_apply",
    ]);
    for (const r of offeredWave4.filter((x) => x.bound === undefined)) {
      expect(r.before, r.toolId).toBeDefined();
      expect(r.confirm, r.toolId).toBeDefined();
      const tools = [r.before?.tool, r.before?.also?.tool].filter(
        (t): t is string => t !== undefined,
      );
      for (const tool of tools) {
        // The dispatcher (`assertBeforeReadIsOwnRead`) refuses any other tool, so an `az` /
        // `gcloud` read (code-execution class) can back no model-offered row.
        expect(isReadOnlyToolId(tool), `${r.toolId} reads ${tool}`).toBe(true);
        expect(isConnectorWriteToolId(tool), `${r.toolId} reads ${tool}`).toBe(false);
      }
    }
    // A Wave 4 row with a preview and a confirm text but no reader is never offered.
    for (const id of [
      "azure_app_service_restart",
      "azure_aks_node_pool_scale",
      "gcp_cloud_run_deploy",
    ]) {
      const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === id);
      expect(r?.before, id).toBeUndefined();
      expect(r !== undefined && isModelOfferableRow(r), id).toBe(false);
    }
  });

  test("D1 (behaviour): a Wave 4 model write whose current state cannot be read is refused before any prompt, dispatches no write and is ledgered as blocked", async () => {
    const { ToolExecutor, NO_POLICY_OVERLAY } = await import("../engine/executor.ts");
    const { createBeforeStateRunner, WAVE4_BEFORE_REFUSAL } = await import(
      "../engine/before-state.ts"
    );
    const { row, withPreview, withConfirm } = await import(
      "../connectors/connector-writes/types.ts"
    );
    const { mcpClientToolKey } = await import("../connectors/lazy-mesh/tool-map.ts");
    // A Wave 4 row with a preview and a confirm text but no reader (nothing to read).
    const noReader = withConfirm(
      withPreview(row("jenkins_build_abort", "jenkins.build.abort", "mesh", 4), {
        target: "{jobName}",
        summary: "Abort {jobName}",
        fields: [],
      }),
      { template: "abort {jobName}" },
    );
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly rows: readonly ConnectorWriteRow[] | undefined;
      readonly toolId: string;
      readonly input: Record<string, unknown>;
      readonly reply: () => unknown;
      readonly reason: string;
      readonly dispatched: readonly string[];
    }> = [
      {
        name: "the read fails",
        rows: undefined,
        toolId: "jenkins_build_trigger",
        input: { jobName: "deploy" },
        reply: () => {
          throw new Error("down");
        },
        reason: WAVE4_BEFORE_REFUSAL,
        dispatched: ["jenkins.before.read"],
      },
      {
        name: "the reply names no job",
        rows: undefined,
        toolId: "jenkins_build_trigger",
        input: { jobName: "deploy" },
        reply: () => ({ content: [{ type: "text", text: "{}" }] }),
        reason: WAVE4_BEFORE_REFUSAL,
        dispatched: ["jenkins.before.read"],
      },
      {
        name: "the reader cannot be built from the input",
        rows: undefined,
        toolId: "jenkins_build_trigger",
        input: { jobName: "" },
        reply: () => ({}),
        reason: WAVE4_BEFORE_REFUSAL,
        dispatched: [],
      },
      {
        name: "the row has no reader",
        rows: [noReader],
        toolId: "jenkins_build_abort",
        input: { jobName: "deploy" },
        reply: () => ({}),
        reason: WAVE4_BEFORE_REFUSAL,
        dispatched: [],
      },
      {
        name: "a GitHub merge names no head sha (the guard's own reason)",
        rows: undefined,
        toolId: "github_pr_merge",
        input: { owner: "acme", repo: "api", pullNumber: 42 },
        reply: () => ({
          content: [
            { type: "text", text: JSON.stringify({ title: "T", head: { sha: "a".repeat(40) } }) },
          ],
        }),
        reason:
          "the merge must name the pull request's current head commit as sha, and it is not that commit",
        dispatched: ["github.before.read"],
      },
    ];
    for (const c of cases) {
      const target = CONNECTOR_WRITE_ROWS.find((r) => r.toolId === c.toolId);
      const actionType = c.rows?.[0]?.actionType ?? target?.actionType ?? "";
      let prompts = 0;
      const dispatched: string[] = [];
      const egress: string[] = [];
      const exec = new ToolExecutor(
        {
          requestApproval: async () => {
            prompts += 1;
            return { approved: true, answerSource: "human" as const };
          },
        },
        { recordAudit: () => {} },
        {
          dispatch: async (a) => {
            dispatched.push(a.type);
            return c.reply();
          },
        },
        undefined,
        { append: (e) => void egress.push(`${e.method}:${e.resultStatus}`) },
        NO_POLICY_OVERLAY,
        undefined,
        { beforeState: createBeforeStateRunner(c.rows === undefined ? {} : { rows: c.rows }) },
      );
      const out = await exec.execute({
        type: actionType,
        origin: "model",
        payload: {
          mcpToolId: mcpClientToolKey(serviceOf(actionType), c.toolId),
          input: c.input,
        },
      });
      expect(out, c.name).toEqual({ status: "rejected", reason: c.reason });
      expect(prompts, c.name).toBe(0);
      expect(dispatched, c.name).toEqual([...c.dispatched]);
      expect(egress[egress.length - 1], c.name).toBe(`${actionType}:blocked`);
    }
  });
  // ---- spec § 5.4: the door's before-state read ----------------------------------------------

  test("no before-state read type is in the frozen HITL set (a read never raises a prompt)", async () => {
    const { HITL_REQUIRED } = await import("../engine/executor.ts");
    for (const t of HITL_REQUIRED) expect(t.endsWith(".before.read")).toBe(false);
    // Every service a write row names: its read type is outside the set.
    for (const r of CONNECTOR_WRITE_ROWS) {
      expect(HITL_REQUIRED.has(`${r.actionType.split(".")[0] ?? ""}.before.read`)).toBe(false);
    }
  });

  test("the beforeStateRows test seam is named by no non-test gateway file but run-ask.ts, its parameter types and the act door's builder call", async () => {
    const files = await readDirFiles("packages/gateway/src");
    const naming = files
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) => /\bbeforeStateRows\b/.test(stripComments(f.contents)))
      .map((f) => f.rel.split("\\").join("/"));
    // Phase 28 AD1: `ipc/capture-rpc.ts` passes the act door's wiring field through to
    // `buildAgentWriteExecutor`. PRODUCTION never sets it: the wiring site,
    // `platform/assemble/capture-door-boot.ts`, does not name it, so the rows are always the write table.
    expect([...naming].sort()).toEqual([
      "engine/run-ask.ts",
      "engine/run-ask/param-types.ts",
      "ipc/capture-rpc.ts",
    ]);
    expect(naming).not.toContain("platform/assemble/capture-door-boot.ts");
  });

  test("the ask executor carries no before-state runner; extras and the write table end the constructor", async () => {
    const runAsk = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    const askAt = runAsk.indexOf("function buildAskExecutor(");
    const askBody = runAsk.slice(askAt, runAsk.indexOf("\n}\n", askAt));
    expect(askBody).toContain("newTurnExecutor(p, p.delegation)");
    expect(askBody).not.toContain("createBeforeStateRunner");
    const exec = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    expect(exec).toMatch(
      /private readonly previewCredentialFor\?: PreviewCredentialResolver,\s*extras: ToolExecutorExtras = \{\},\s*private readonly writeTable\?: WriteTable,\s*\)/,
    );
  });

  test("D40 exists with its three clauses, run() calls it, and its files are anchors", async () => {
    const audit = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    for (const id of [
      "before-read-literal-confined",
      "before-state-runner-confined",
      "before-read-guard-present",
    ]) {
      expect(audit).toContain(id);
    }
    const runAt = audit.indexOf("async function run(");
    expect(audit.slice(runAt)).toContain("checkBeforeStateRead(files)");
    for (const anchor of [
      "packages/gateway/src/engine/before-state.ts",
      "packages/gateway/src/connectors/registry.ts",
    ]) {
      expect(RULE_ANCHORS).toContain(anchor);
    }
  });

  test("the production tree has no violation of D40, and D40 rejects a rogue read type", async () => {
    const files = (await readDirFiles("packages/gateway/src")).map((f) => ({
      relPath: `packages/gateway/src/${f.rel}`,
      contents: f.contents,
    }));
    expect(checkBeforeStateRead(files)).toEqual([]);
    const rogue = [
      ...files,
      {
        relPath: "packages/gateway/src/engine/rogue.ts",
        contents: 'const t = "jira.before.read";',
      },
    ];
    expect(checkBeforeStateRead(rogue).map((v) => v.rule)).toEqual([
      "before-read-literal-confined",
    ]);
  });

  test("B2a: a before-state guard refusal is produced only in before-state.ts and consumed only by executor.ts", async () => {
    const files = (await readDirFiles("packages/gateway/src")).filter(
      (f) => !f.rel.endsWith(".test.ts"),
    );
    const naming = (re: RegExp): string[] =>
      files
        .filter((f) => re.test(stripComments(f.contents)))
        .map((f) => f.rel.split("\\").join("/"))
        .sort((a, b) => a.localeCompare(b));
    // The refusal value's type and the error are named by these two files only.
    expect(naming(/\bBeforeStateRefusal\b/)).toEqual(["engine/before-state.ts"]);
    expect(naming(/\bBeforeStateRefusedError\b/)).toEqual([
      "engine/before-state.ts",
      "engine/executor.ts",
    ]);
    // The runner is `engine/before-state.ts` and the modules under `engine/before-state/`.
    const runnerModules = await readDirConcat("packages/gateway/src/engine/before-state");
    expect(runnerModules).not.toBe("");
    const runner = stripComments(
      `${await read("packages/gateway/src/engine/before-state.ts")}\n${runnerModules}`,
    );
    // The ONE construction of the refusal (`refusalOf`), from the reader's own guard reason, or
    // (D1) the fixed Wave 4 text when no guard applies to a Wave 4 row.
    expect(runner.match(/status: "refused"/g)).toHaveLength(2); // the type's field, and the value
    expect(runner.match(/refusalOf[(]/g)).toHaveLength(3); // the definition and its two uses
    expect(runner).toContain("const guardReason = guarded ? reader.guard?.reason : undefined;");
    expect(runner).toContain("const refusal = refusalOf(guardReason ?? WAVE4_BEFORE_REFUSAL);");
    const exec = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    const previewAt = exec.indexOf("private async captureBeforePhase(");
    const previewBody = exec.slice(previewAt, exec.indexOf("\n  }\n", previewAt));
    expect(previewBody).toContain(
      'if (before.status === "refused") throw new BeforeStateRefusedError(before.reason);',
    );
    expect(exec.match(/new BeforeStateRefusedError\(/g)).toHaveLength(1);
    // D1: a Wave 4 model write whose preview is absent is refused by the runner module's own
    // helper (the error is constructed there), before any read or prompt.
    expect(previewBody).toContain("throwIfWave4WithoutPreview(action, this.rows());");
    expect(runner).toContain("export function throwIfWave4WithoutPreview(");
    const gateAt = exec.indexOf("private statusOfGateThrow(");
    const gateBody = exec.slice(gateAt, exec.indexOf("\n  }\n", gateAt));
    expect(exec.match(/instanceof BeforeStateRefusedError/g)).toHaveLength(1);
    expect(gateBody).toMatch(
      /else if \(e instanceof BeforeStateRefusedError \|\| e instanceof PrepareRefusedError\) \{\s*return refuseGate\(record, e\.reason\);/,
    );
    // The one helper sets BOTH the caller's reason and the audit reason from the same fixed text.
    expect(exec).toMatch(
      /function refuseGate\(record: GateRecord, reason: string\): "rejected" \{\s*record\.rejectReason = reason;\s*record\.hitlRejectReason = reason;\s*return "rejected";/,
    );
  });

  test("B2a: a guard refusal reaches no consent prompt and dispatches no write (behaviour)", async () => {
    const { ToolExecutor, NO_POLICY_OVERLAY } = await import("../engine/executor.ts");
    const { createBeforeStateRunner } = await import("../engine/before-state.ts");
    const { row, withBefore, withPreview } = await import(
      "../connectors/connector-writes/types.ts"
    );
    const reason = "the model cannot do this; ask the owner";
    const guardedRow = withBefore(
      withPreview(row("jira_issue_update", "jira.issue.update", "mesh", 2), {
        target: "{issueKey}",
        summary: "Update {issueKey}",
        fields: [],
      }),
      {
        tool: "jira_issue_get",
        argKeys: ["issueKey"],
        args: (input) => ({ issueKey: input["issueKey"] }),
        select: () => [],
        guard: { reason, appliesTo: () => true, allows: () => false },
      },
    );
    let prompts = 0;
    const dispatched: string[] = [];
    const egress: string[] = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          prompts += 1;
          return { approved: true, answerSource: "human" as const };
        },
      },
      { recordAudit: () => {} },
      {
        dispatch: async (a) => {
          dispatched.push(a.type);
          return {};
        },
      },
      undefined,
      { append: (e) => void egress.push(`${e.method}:${e.resultStatus}`) },
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner({ rows: [guardedRow] }) },
    );
    const out = await exec.execute({
      type: "jira.issue.update",
      origin: "model",
      payload: { mcpToolId: "jira_jira_issue_update", input: { issueKey: "NIM-1" } },
    });
    expect(out).toEqual({ status: "rejected", reason });
    expect(prompts).toBe(0);
    expect(dispatched).toEqual(["jira.before.read"]);
    expect(egress).toEqual(["jira.before.read:authorized", "jira.issue.update:blocked"]);
  });
});
