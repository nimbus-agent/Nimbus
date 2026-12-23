import { describe, expect, test } from "bun:test";
import {
  checkConfirmComparison,
  RULE_ANCHORS,
} from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  censusCapabilities,
  censusPrepareReply,
  confirmableInput,
  read,
  readDirFiles,
} from "../../test/helpers/security-invariants.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { serviceOf } from "../engine/service-of.ts";

describe("I53 — a first-party connector write reaches the model only through the owner-turn door", () => {
  test("D0a: every Wave 4 write on every door reaches dispatch only after an exact type-to-confirm match at the executor gate", async () => {
    const { NO_POLICY_OVERLAY, ToolExecutor } = await import("../engine/executor.ts");
    const wave4 = CONNECTOR_WRITE_ROWS.filter((r) => r.wave === 4);
    expect(wave4).toHaveLength(87);
    const failures: string[] = [];
    for (const row of wave4) {
      const input = confirmableInput(row);
      const action = {
        type: row.actionType,
        payload: row.transport === "mesh" ? { mcpToolId: row.toolId, input } : input,
      };
      // A bound row (D1c) is prepared first; the fake connector answers that read.
      const prepared = censusPrepareReply(row, input);
      const refusedByRow = row.refuse !== undefined;
      const attempt = async (
        channel: "plain" | "exact" | "wrong" | "empty",
      ): Promise<{ status: string; dispatched: number; plainAsked: number }> => {
        let dispatched = 0;
        let plainAsked = 0;
        const exec = new ToolExecutor(
          {
            requestApproval: async () => {
              plainAsked += 1;
              return { approved: true, answerSource: "human" as const };
            },
            ...(channel === "plain"
              ? {}
              : {
                  requestConfirmedApproval: async (req: { confirmText: string }) => ({
                    approved: true,
                    typed:
                      channel === "exact"
                        ? req.confirmText
                        : channel === "wrong"
                          ? `${req.confirmText} `
                          : "",
                    answerSource: "human" as const,
                  }),
                }),
          },
          { recordAudit: () => {} },
          {
            dispatch: async (a: { type: string }) => {
              if (prepared !== undefined && a.type.endsWith(".write.prepare")) return prepared;
              // D2 (static D43): the gateway's own discard of an unused change set is not the write.
              if (
                a.type === "iac.cloudformation.changeset.discard" &&
                row.actionType !== "iac.cloudformation.changeset.discard"
              ) {
                return {};
              }
              dispatched += 1;
              return {};
            },
            ...censusCapabilities(row),
          },
          undefined,
          NULL_EGRESS_SINK,
          NO_POLICY_OVERLAY,
        );
        const res = await exec.execute(action);
        return { status: res.status, dispatched, plainAsked };
      };
      // A row the gate refuses itself (D2: the Pulumi apply): refused on every channel, nobody asked.
      if (refusedByRow) {
        for (const channel of ["plain", "exact", "wrong", "empty"] as const) {
          const r = await attempt(channel);
          if (r.status !== "rejected" || r.dispatched !== 0 || r.plainAsked !== 0) {
            failures.push(`${row.toolId}: a row-refused write ran on the ${channel} channel`);
          }
        }
        continue;
      }
      const plain = await attempt("plain");
      if (plain.status !== "rejected" || plain.dispatched !== 0 || plain.plainAsked !== 0) {
        failures.push(`${row.toolId}: a plain-only channel approved or was asked`);
      }
      for (const bad of ["wrong", "empty"] as const) {
        const r = await attempt(bad);
        if (r.status !== "rejected" || r.dispatched !== 0) failures.push(`${row.toolId}: ${bad}`);
      }
      const exact = await attempt("exact");
      if (exact.status !== "ok" || exact.dispatched !== 1 || exact.plainAsked !== 0) {
        failures.push(`${row.toolId}: the exact text did not approve alone`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("D0a: a Wave 4 tool named by mcpToolId runs only under its own action type, whatever the type's HITL class (the pairing, at the gate and at the dispatcher)", async () => {
    const { NO_POLICY_OVERLAY, ToolExecutor } = await import("../engine/executor.ts");
    const { createConnectorDispatcher } = await import("../connectors/registry.ts");
    const wave4 = CONNECTOR_WRITE_ROWS.filter((r) => r.wave === 4 && r.transport === "mesh");
    expect(wave4).toHaveLength(79);
    const failures: string[] = [];
    for (const row of wave4) {
      const input = confirmableInput(row);
      const other = wave4.find((r) => r.actionType !== row.actionType)?.actionType ?? "";
      const key = `${serviceOf(row.actionType)}_${row.toolId}`;
      for (const type of ["search.run", "pipeline.trigger", other]) {
        for (const mcpToolId of [row.toolId, key]) {
          let dispatched = 0;
          let asked = 0;
          const exec = new ToolExecutor(
            {
              requestApproval: async () => {
                asked += 1;
                return { approved: true, answerSource: "human" as const };
              },
              requestConfirmedApproval: async (req: { confirmText: string }) => {
                asked += 1;
                return { approved: true, typed: req.confirmText, answerSource: "human" as const };
              },
            },
            { recordAudit: () => {} },
            {
              dispatch: async () => {
                dispatched += 1;
                return {};
              },
            },
            undefined,
            NULL_EGRESS_SINK,
            NO_POLICY_OVERLAY,
          );
          const res = await exec.execute({ type, payload: { mcpToolId, input } });
          if (res.status !== "rejected" || dispatched !== 0 || asked !== 0) {
            failures.push(`${type} + ${mcpToolId}: ran or asked`);
          }
        }
      }
      // The dispatcher refuses it on its own, with the gate out of the picture.
      let ran = 0;
      const d = createConnectorDispatcher({
        listTools: async () => ({
          [key]: {
            execute: async () => {
              ran += 1;
              return {};
            },
          },
        }),
      });
      const err = await d.dispatch({ type: "search.run", payload: { mcpToolId: key, input } }).then(
        () => "",
        (e: unknown) => String(e),
      );
      if (ran !== 0 || !err.includes("ERR_WRITE_TOOL_ACTION_MISMATCH")) {
        failures.push(`${key}: the dispatcher ran it under search.run`);
      }
    }
    expect(failures).toEqual([]);
  });

  test("D0a: a Wave 4 row is model-offerable only with a before reader AND a confirm target; the seven mail sends are never offered", async () => {
    const { isModelOfferableRow, MODEL_NEVER_OFFERED_TOOL_IDS } = await import(
      "../connectors/connector-writes/model-offerable.ts"
    );
    const template = { target: "t", summary: "s", fields: [] };
    const reader = {
      tool: "x_get",
      argKeys: ["id"],
      args: (i: Readonly<Record<string, unknown>>) => ({ id: i["id"] }),
      select: () => [],
    };
    const base = {
      toolId: "x_y",
      actionType: "x.y",
      transport: "write" as const,
      wave: 4 as const,
      preview: template,
    };
    expect(isModelOfferableRow({ ...base, before: reader })).toBe(false);
    expect(isModelOfferableRow({ ...base, confirm: { template: "{id}" } })).toBe(false);
    expect(isModelOfferableRow({ ...base, before: reader, confirm: { template: "{id}" } })).toBe(
      true,
    );
    // The seven mail sends (OR-W34-1), since D1 the Bitbucket merge (no head precondition), and
    // since D2 the rows that stay owner-only: Terraform destroy, Pulumi, the change-set discard and
    // (OR-S4-DRIFT) the accept-drift apply (D3a took the Kubernetes apply off the list: it is offered while a pair is approved),
    // since the Phase 9.7 close (OR-97-1) the four az/gcloud-read cloud rows and the pod delete, the 0.21.0 init, the 0.28.0 AWS cost creates and the 0.29.0 Azure, 0.30.0 GCP, 0.31.0 Vantage, 0.32.0 Kubecost and 0.33.0 CloudZero budget creates, and the two Okta and two FireHydrant writes, which have the owner's `security.respond`.
    // and the 0.36.0 Datadog, CloudHealth and Flexera budget creates and CloudHealth anomaly feedback.
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.size).toBe(34);
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has("gcp_cloud_run_deploy")).toBe(true);
    expect(MODEL_NEVER_OFFERED_TOOL_IDS.has("bitbucket_pr_merge")).toBe(true);
    for (const r of CONNECTOR_WRITE_ROWS) {
      if (r.wave === 4) expect(r.confirm, r.toolId).toBeDefined();
    }
  });

  test("D41 exists with its clauses, run() calls it, and its files are anchors", async () => {
    const audit = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    for (const id of [
      "confirm-channel-confined",
      "confirm-coordinator-confined",
      "confirm-render-confined",
      "confirm-comparison-confined",
      "confirm-order-pinned",
    ]) {
      expect(audit).toContain(id);
    }
    const runAt = audit.indexOf("async function run(");
    expect(audit.slice(runAt)).toContain("checkConfirmComparison(files)");
    for (const anchor of [
      "packages/gateway/src/engine/executor.ts",
      "packages/gateway/src/ipc/capture-rpc.ts",
      "packages/gateway/src/ipc/consent.ts",
    ]) {
      expect(RULE_ANCHORS).toContain(anchor);
    }
  });

  test("the production tree has no violation of D41, and D41 rejects a rogue channel call and a rogue comparison", async () => {
    const files = (await readDirFiles("packages/gateway/src")).map((f) => ({
      relPath: `packages/gateway/src/${f.rel}`,
      contents: f.contents,
    }));
    expect(checkConfirmComparison(files)).toEqual([]);
    const rogue = [
      ...files,
      {
        relPath: "packages/gateway/src/ipc/rogue.ts",
        contents:
          "async function f(c, text) {\n  const a = await c.requestConfirmedApproval(r);\n  return a.typed === text;\n}\n",
      },
    ];
    expect(checkConfirmComparison(rogue).map((v) => v.rule)).toEqual([
      "confirm-channel-confined",
      "confirm-comparison-confined",
    ]);
  });

  test("D0a: the strict comparison lives in the executor with no trim or case fold; the coordinator never judges", async () => {
    const exec = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    const at = exec.indexOf("private async confirmedOwnerPrompt(");
    const body = exec.slice(at, exec.indexOf("\n  }\n", at));
    expect(body).toContain("answer.typed === req.confirmText");
    expect(body).not.toMatch(/trim|toLowerCase|toUpperCase|localeCompare|normalize/);
    const consent = stripComments(await read("packages/gateway/src/ipc/consent.ts"));
    expect(consent).not.toMatch(/\.typed\s*[!=]==|confirmText\s*[!=]==\s*(?!undefined)\S/);
    // The plain channel method keeps its three parameters; its answer now names its source (SA1).
    const types = stripComments(await read("packages/gateway/src/engine/types.ts"));
    expect(types).toMatch(
      /requestApproval\(\s*prompt: string,\s*details\?: Record<string, unknown>,\s*actionType\?: string,\s*\): Promise<ApprovalAnswer>;/,
    );
  });
});
