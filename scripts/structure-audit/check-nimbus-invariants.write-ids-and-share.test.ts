import { describe, expect, test } from "bun:test";
import {
  checkConnectorWriteConfinement,
  checkForwardShareConfinement,
  checkShareConsentBrokerConfinement,
  checkSharePublishConfinement,
  checkTribalKbWriteInvariant,
} from "./check-nimbus-invariants.ts";

describe("D19 — tribal KB write-id confinement", () => {
  // D20's sibling rule shipped with a full describe block and this one shipped with none, so
  // until now nothing proved D19 could fail at all. An allow-list guard that never fires is
  // indistinguishable from one that is working.
  test("flags a KB write tool id referenced outside the write-gate", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/ipc/some-handler.ts",
        contents: `dispatch("notion_kb_append")`,
      },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("D19-tribal-kb-write");
    expect(v[0]?.line).toBe(1);
  });

  test("flags the confluence id too", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/tribal/somewhere-else.ts",
        contents: `const id = "confluence_kb_append";`,
      },
    ]);
    expect(v).toHaveLength(1);
  });

  test("allows the write-gate itself", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/tribal/tribal-write-gate.ts",
        contents: `const ids = ["notion_kb_append", "confluence_kb_append"];`,
      },
    ]);
    expect(v).toEqual([]);
  });

  test("ignores a mention inside a comment", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/ipc/some-handler.ts",
        contents: `// notion_kb_append is gated elsewhere
const x = 1;`,
      },
    ]);
    expect(v).toEqual([]);
  });

  test("skips test files", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/ipc/some-handler.test.ts",
        contents: `dispatch("notion_kb_append")`,
      },
    ]);
    expect(v).toEqual([]);
  });

  test("reports the offending line number, not just the file", () => {
    const v = checkTribalKbWriteInvariant([
      {
        relPath: "packages/gateway/src/ipc/some-handler.ts",
        contents: `const a = 1;
const b = 2;
dispatch("notion_kb_append")`,
      },
    ]);
    expect(v[0]?.line).toBe(3);
  });
});

describe("D20 — connector write-id confinement (every row in connectors/connector-writes)", () => {
  test("a migrated write id outside the allowed sites is a D20 violation", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/agents/x.ts",
        contents: `const id = "jira_issue_create";`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D20-connector-write"]);
  });

  test("a namespaced <server>_<tool> write id outside the allowed sites is a D20 violation", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/agents/x.ts",
        contents: `const id = "jira_jira_issue_create";`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D20-connector-write"]);
  });

  test("a longer id that merely ends in a write id's letters is not flagged", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/agents/x.ts",
        contents: `const id = "xjira_issue_create";`,
      },
    ]);
    expect(v).toEqual([]);
  });

  test("proposable-actions.ts is no longer an allowed site (the table was deleted in AD3b)", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/proposable-actions.ts",
        contents: `const id = "jira_issue_create";`,
      },
    ]);
    expect(v.length).toBeGreaterThan(0);
  });

  test("connector-code-execution-tool-ids.ts may name write ids", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/connector-code-execution-tool-ids.ts",
        contents: `const id = "argocd_app_sync";`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("a file under connector-writes/ may name write ids", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/connector-writes/anything.ts",
        contents: `const id = "jira_issue_create";`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("the deleted warehouse-write-tools.ts path is now flagged", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/warehouse-write-tools.ts",
        contents: `const id = "tableau_datasource_refresh";`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D20-connector-write"]);
  });

  test("flags a write tool id referenced outside the allowed sites", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/ipc/some-handler.ts",
        contents: `dispatch("tableau_datasource_refresh")`,
      },
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("D20-connector-write");
  });

  test("flags a gitops write tool id literal outside the allowed set", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/engine/agent.ts",
        contents: `const x = "argocd_app_sync";`,
      },
    ]);
    expect(v.some((x) => x.rule === "D20-connector-write")).toBe(true);
  });

  test("does NOT flag the gitops-ml row file", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/connector-writes/gitops-ml.ts",
        contents: `row("argocd_app_sync", "argocd.app.sync", "write", 4);`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("allows the SSoT, connector servers, and transport/dispatch sites", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/connectors/connector-writes/warehouse-bi.ts",
        contents: `"tableau_datasource_refresh"`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("requires answerFederatedInvoke to consult isWriteForbiddenToolId", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/federation/invoke-gate.ts",
        contents: `export async function answerFederatedInvoke() { return; }`,
      },
    ]);
    expect(v.some((x) => x.rule === "D20-invoke-gate-predicate")).toBe(true);
  });

  test("requires answerFederatedInvoke to consult isCodeExecutionForbiddenToolId too", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/federation/invoke-gate.ts",
        contents: `if (ctx.isWriteForbiddenToolId?.(q.toolId) === true) audit(ctx, q, "write_forbidden");`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D20-invoke-gate-code-execution"]);
  });

  test("a mention in a comment does not count as consulting it", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/federation/invoke-gate.ts",
        contents: `if (ctx.isWriteForbiddenToolId?.(q.toolId) === true) return;\n// isCodeExecutionForbiddenToolId(q.toolId): TODO`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual(["D20-invoke-gate-code-execution"]);
  });

  test("declaring the ctx fields is not consulting them — the gate must CALL both", () => {
    // The real InvokeGateCtx declares both fields, so a name-only check passed with the calls gone.
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/federation/invoke-gate.ts",
        contents: `export interface InvokeGateCtx {
  readonly isWriteForbiddenToolId?: (toolId: string) => boolean;
  readonly isCodeExecutionForbiddenToolId: (toolId: string) => boolean;
}
export async function answerFederatedInvoke(ctx: InvokeGateCtx) { return ctx; }`,
      },
    ]);
    expect(v.map((x) => x.rule)).toEqual([
      "D20-invoke-gate-predicate",
      "D20-invoke-gate-code-execution",
    ]);
  });

  test("does NOT flag invoke-gate.ts when it consults both predicates", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/federation/invoke-gate.ts",
        contents: `if (ctx.isWriteForbiddenToolId?.(q.toolId) === true) audit(ctx, q, "write_forbidden");
if (ctx.isCodeExecutionForbiddenToolId(q.toolId)) audit(ctx, q, "code_execution_forbidden");`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("ignores .test.ts files", () => {
    const v = checkConnectorWriteConfinement([
      {
        relPath: "packages/gateway/src/ipc/some-handler.test.ts",
        contents: `dispatch("tableau_datasource_refresh")`,
      },
    ]);
    expect(v).toHaveLength(0);
  });
});

describe("D21 (I27) extension — createShare call-site + consent-broker wiring confinement", () => {
  const WIRING = "packages/gateway/src/platform/assemble/share-consent-wiring.ts";
  const GOOD = `broker.setTargetedSend(s); requestApproval: (...a) => broker.requestFrom(i, t, o),
    respondApproval: (id, ok, may) => broker.respondIf(id, ok, may), x: () => broker.denyFrom(c)`; // see share-consent-wiring.test.ts

  test("flags createShare named outside the gate + share-rpc sites", () => {
    const v = checkShareConsentBrokerConfinement([
      {
        relPath: "packages/gateway/src/ipc/some-handler.ts",
        contents: `const r = await createShare(req, deps);`,
      },
    ]);
    expect(v.some((x) => x.rule === "D21-createshare-callsite")).toBe(true);
  });

  test("allows createShare in share-gate.ts and share-rpc.ts (their home + the sole wiring file)", () => {
    const v = checkShareConsentBrokerConfinement([
      {
        relPath: "packages/gateway/src/share/share-gate.ts",
        contents: `export async function createShare() {}`,
      },
      {
        relPath: "packages/gateway/src/ipc/share-rpc.ts",
        contents: `const result = await createShare(req, deps);`,
      },
      { relPath: WIRING, contents: GOOD },
    ]);
    expect(v).toHaveLength(0);
  });

  test("ignores .test.ts files (createShare may be named freely in tests)", () => {
    const v = checkShareConsentBrokerConfinement([
      {
        relPath: "packages/gateway/src/ipc/share-rpc.test.ts",
        contents: `await createShare(req, deps);`,
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("D21: forwardShare called outside share-forward.ts + federation-rpc.ts is a violation", () => {
    const v = checkForwardShareConfinement([
      {
        relPath: "packages/gateway/src/ipc/some-other.ts",
        contents: "await forwardShare(req, deps);",
      },
    ]);
    expect(v.map((x) => x.rule)).toContain("D21-forwardshare-callsite");
  });

  test("D21: forwardShare called from its home + wiring site is allowed", () => {
    const v = checkForwardShareConfinement([
      {
        relPath: "packages/gateway/src/share/share-forward.ts",
        contents: "export async function forwardShare() {}",
      },
      {
        relPath: "packages/gateway/src/ipc/federation-rpc.ts",
        contents: "await forwardShare(req, deps);",
      },
    ]);
    expect(v).toHaveLength(0);
  });

  test("D21: share.publish is allowed in the HITL frozen set, not in the executor's facade", () => {
    const rulesFor = (relPath: string): string[] =>
      checkSharePublishConfinement([{ relPath, contents: '  "share.publish",' }]).map(
        (x) => x.rule,
      );
    expect(rulesFor("packages/gateway/src/engine/executor/hitl-required.ts")).toEqual([]);
    expect(rulesFor("packages/gateway/src/engine/executor.ts")).toEqual(["D21-share-publish"]);
  });

  test("D21: share.publish named in share-forward.ts is allowed (re-forward audit action)", () => {
    const v = checkSharePublishConfinement([
      {
        relPath: "packages/gateway/src/share/share-forward.ts",
        contents: 'actionType: "share.publish"',
      },
    ]);
    expect(v).toHaveLength(0);
  });
});
