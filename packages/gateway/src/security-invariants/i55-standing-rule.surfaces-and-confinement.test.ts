import { describe, expect, test } from "bun:test";
import {
  checkStandingApprovals,
  RULE_ANCHORS,
} from "../../../../scripts/structure-audit/check-nimbus-invariants.ts";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  read,
  readDirFiles,
  readSplitModule,
  readTauriBridge,
} from "../../test/helpers/security-invariants.ts";
import { agentDoorRow } from "../connectors/connector-writes/agent-door.ts";
import { NOW as i55Now } from "../connectors/connector-writes/standing-fixtures.test-helpers.ts";
import { baseScenario as i55BaseScenario } from "../connectors/connector-writes/standing-scenarios.test-helpers.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { HITL_REQUIRED, ToolExecutor } from "../engine/executor.ts";
import { createStandingOwnerAsk, dispatchStandingRpc } from "../ipc/standing-rpc.ts";

// ---------------------------------------------------------------------------------------------
// I55 — the standing-approval taint barrier (Phase 10 SA3)
// ---------------------------------------------------------------------------------------------
describe("I55 — a standing rule approves a write only inside approvalPhase, for an exactly matching owner-workflow action", () => {
  test("census: no production `new ToolExecutor(` site is handed standing-rule dependencies, except through buildWorkflowWriteExecutor", async () => {
    const sites: string[] = [];
    for (const f of await readDirFiles("packages/gateway/src")) {
      if (f.rel.endsWith(".test-helpers.ts")) continue;
      const code = stripComments(f.contents);
      let at = code.indexOf("new ToolExecutor(");
      while (at !== -1) {
        // The argument list: up to the matching close paren.
        let depth = 0;
        let end = at + "new ToolExecutor".length;
        for (; end < code.length; end++) {
          if (code[end] === "(") depth++;
          else if (code[end] === ")" && --depth === 0) break;
        }
        const args = code.slice(at, end);
        sites.push(f.rel);
        expect(args, `${f.rel} passes standing rules to a ToolExecutor directly`).not.toMatch(
          /standingRules/,
        );
        at = code.indexOf("new ToolExecutor(", end);
      }
    }
    expect(sites.length).toBeGreaterThan(5);
    // The one place the dependencies are given: run-ask's private workflow maker (SA4), which both the
    // attended and the unattended builder call.
    const askSrc = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    const at = askSrc.indexOf("function newWorkflowWriteExecutor(");
    const body = askSrc.slice(at, askSrc.indexOf("\n}\n", at));
    expect(body).toMatch(/standingRules:\s*createStandingRuleDeps\(/);
    const askWhole = stripComments(await readSplitModule("packages/gateway/src/engine/run-ask.ts"));
    expect(askWhole.match(/standingRules\s*\??:/g) ?? []).toHaveLength(1);
    // The model door's and the ask turn's executors have none.
    const door = askSrc.slice(
      askSrc.indexOf("export function buildModelWriteExecutor("),
      askSrc.indexOf("export function buildWorkflowWriteExecutor("),
    );
    expect(door).not.toContain("standingRules");
  });

  test("gateway-main hands the workflow executor the LIVE policy accessor, and nothing else the check reads", async () => {
    const src = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    const at = src.indexOf("buildWorkflowWriteExecutor({");
    const body = src.slice(at, src.indexOf("\n          }),", at));
    expect(body).toMatch(/enforcedPolicy:\s*platform\.enforcedPolicy/);
  });

  test("the HITL set holds both standing action types and no write row routes to them (never an MCP proposal)", async () => {
    for (const t of ["standing.rule.create", "standing.rule.resume"]) {
      expect(HITL_REQUIRED.has(t), t).toBe(true);
      expect(agentDoorRow(t), t).toBeUndefined();
    }
  });

  test("I20: an active delegate is never asked to approve standing.rule.create or standing.rule.resume", async () => {
    for (const type of ["standing.rule.create", "standing.rule.resume"]) {
      let asked = 0;
      let prompts = 0;
      const exec = new ToolExecutor(
        {
          requestApproval: async () => {
            prompts += 1;
            return { approved: false, answerSource: "human" as const };
          },
        },
        { recordAudit: () => {} },
        { dispatch: async () => ({}) },
        {
          store: {
            activeDelegateePeer: () => "peer:delegate",
            activeDelegateFor: () => true,
          } as never,
          requestRemote: async () => {
            asked += 1;
            return { kind: "answered", approved: true, peerId: "peer:delegate" } as never;
          },
          isOperatorValid: () => true,
        } as never,
        NULL_EGRESS_SINK,
      );
      const out = await exec.gate({ type, payload: { promptText: "x" } });
      expect(out, type).toEqual({ status: "rejected", reason: "User declined consent gate." });
      expect(asked, type).toBe(0);
      expect(prompts, type).toBe(1);
    }
    const src = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    // The delegation fallback is the one owner-only predicate, which names both standing types.
    expect(src).toMatch(/isOwnerOnlyActionType\(action\.type\)/);
    const predicate = await read("packages/gateway/src/engine/executor/hitl-required.ts");
    expect(stripComments(predicate)).toMatch(
      /function isOwnerOnlyActionType[\s\S]*?isStandingRuleActionType\(type\)/,
    );
  });

  test("a standing.create answered by --yes (auto), a script or an old client (unknown) is refused; only a human counts", async () => {
    for (const answerSource of ["auto", "script", "unknown"] as const) {
      const s = i55BaseScenario();
      const ask = createStandingOwnerAsk({
        consent: { requestApproval: async () => ({ approved: true, answerSource }) },
        audit: { recordAudit: (e) => appendAuditEntry(s.db, e) },
      });
      const out = await dispatchStandingRpc(
        "standing.create",
        { workflow: "weekly-mail-clean", step: "archive" },
        {
          db: s.db,
          callerKind: "cli",
          policyAllows: () => true,
          askOwner: ask,
          recordNarrowing: () => {},
          frozenHitl: (t) => HITL_REQUIRED.has(t),
          now: () => i55Now,
        },
      ).then(
        () => "created",
        (e: unknown) => (e as { rpcData?: { code?: string } }).rpcData?.code,
      );
      expect(out, answerSource).toBe("ERR_STANDING_NEEDS_HUMAN");
    }
  });

  test("standing.* is refused over LAN for every method, a write-permitted peer included", async () => {
    const { checkLanMethodAllowed } = await import("../ipc/lan-rpc.ts");
    for (const m of ["list", "show", "fires", "create", "pause", "resume", "revoke", "anything"]) {
      expect(
        () => checkLanMethodAllowed(`standing.${m}`, { peerId: "peer:x", writeAllowed: true }),
        m,
      ).toThrow(/ERR_METHOD_NOT_ALLOWED/);
    }
  });

  test("the renderer allowlist names standing list/show/fires/pause/revoke and neither create nor resume", async () => {
    const rust = await readTauriBridge();
    for (const m of ["fires", "list", "pause", "revoke", "show"]) {
      expect(rust).toMatch(new RegExp(`^\\s*"standing\\.${m}",\\s*$`, "m"));
    }
    for (const m of ["create", "resume"]) {
      expect(rust).not.toMatch(new RegExp(`^\\s*"standing\\.${m}",\\s*$`, "m"));
      expect(rust).toContain(`assert!(!is_method_allowed("standing.${m}"));`);
    }
  });

  test("workflow.run derives the trigger from the connection: LAN, mcp, unknown and http runs carry no provenance", async () => {
    const { workflowTriggerOf } = await import("../ipc/server/inline-handlers.ts");
    expect(workflowTriggerOf("cli")).toBe("owner_cli");
    expect(workflowTriggerOf("ui")).toBe("owner_ui");
    for (const kind of ["unknown", "mcp", "http", "chatops", "fleet", "push"] as const) {
      expect(workflowTriggerOf(kind), kind).toBeUndefined();
    }
  });

  test("D44 exists with its clauses, run() calls it, and the production tree has no violation", async () => {
    const audit = await read("scripts/structure-audit/check-nimbus-invariants.ts");
    for (const id of [
      "standing-provenance-confined",
      "standing-tables-confined",
      "standing-step-order-pinned",
      "standing-outcome-confined",
      "standing-rules-dep-confined",
      "standing-unattended-confined",
      "standing-learning-confined",
    ]) {
      expect(audit).toContain(id);
    }
    const runAt = audit.indexOf("async function run(");
    expect(audit.slice(runAt)).toContain("checkStandingApprovals(files)");
    const files = (await readDirFiles("packages/gateway/src")).map((f) => ({
      relPath: `packages/gateway/src/${f.rel}`,
      contents: f.contents,
    }));
    expect(checkStandingApprovals(files)).toEqual([]);
    for (const anchor of [
      "packages/gateway/src/standing/standing-rule-store.ts",
      "packages/gateway/src/engine/standing-rule-step.ts",
      "packages/gateway/src/automation/workflow-write-step.ts",
    ]) {
      expect(RULE_ANCHORS).toContain(anchor);
    }
  });
});
