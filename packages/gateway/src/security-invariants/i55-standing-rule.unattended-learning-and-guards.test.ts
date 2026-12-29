import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import {
  freshDb as i55FreshDb,
  NOW as i55Now,
  seedWorkflow as i55SeedWorkflow,
} from "../connectors/connector-writes/standing-fixtures.test-helpers.ts";
import { HITL_REQUIRED } from "../engine/executor.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchStandingRpc } from "../ipc/standing-rpc.ts";

describe("I55 SA4 — a scheduled run is unattended: a rule or a block, never a prompt", () => {
  test("no client kind can produce the trigger `schedule`: only the scheduler module writes it", async () => {
    const { workflowTriggerOf } = await import("../ipc/server/inline-handlers.ts");
    for (const kind of [
      "cli",
      "mcp",
      "ui",
      "http",
      "chatops",
      "fleet",
      "push",
      "unknown",
    ] as const) {
      expect(workflowTriggerOf(kind), kind).not.toBe("schedule");
    }
    const sched = stripComments(
      await read("packages/gateway/src/automation/workflow-scheduler.ts"),
    );
    expect(sched.match(/trigger\s*:\s*"schedule"/g) ?? []).toHaveLength(1);
    // The scheduler can ask nobody: it names no consent coordinator, no client id and no builder.
    for (const forbidden of [
      /consent/i,
      /clientId/,
      /buildUnattendedWorkflowWriteExecutor/,
      /delegat/i,
    ]) {
      expect(sched, String(forbidden)).not.toMatch(forbidden);
    }
  });

  test("the unattended builder takes no client and no consent coordinator, and uses a channel that denies", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/run-ask.ts"));
    const params = await read("packages/gateway/src/engine/run-ask/param-types.ts");
    expect(stripComments(params)).toMatch(
      /export type UnattendedWorkflowWriteExecutorParams = Omit<\s*WorkflowWriteExecutorParams,\s*"clientId" \| "consentCoordinator"\s*>/,
    );
    const at = src.indexOf("export function buildUnattendedWorkflowWriteExecutor(");
    const body = src.slice(at, src.indexOf("\n}\n", at));
    expect(body).toContain("NEVER_ASKED_CONSENT");
    expect(body).not.toContain("bindConsentChannel");
    const from = src.indexOf("const NEVER_ASKED_CONSENT");
    const channel = src.slice(from, src.indexOf("\n};\n", from));
    expect(channel).toContain("approved: false");
  });

  test("gateway-main builds the scheduler from a factory, behind the demo check, and retires it on shutdown", async () => {
    const src = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    const at = src.indexOf("const workflowScheduler =");
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, src.indexOf("\n        });\n", at));
    expect(body).toMatch(/platform\.paths\.demo === true\s*\?\s*undefined/);
    expect(body).toMatch(/makeExecutor:\s*\(\)\s*=>\s*buildUnattendedWorkflowWriteExecutor\(/);
    expect(body).not.toContain("consentCoordinator");
    expect(body).not.toContain("clientId");
    expect(body).toMatch(/enforcedPolicy:\s*platform\.enforcedPolicy/);
    // Retired on shutdown and its drain AWAITED (started together with the other schedulers', MB5, so no
    // timer keeps ticking while another drains). `gateway-main/gateway-shutdown.test.ts` runs that order.
    expect(src).toMatch(/new GatewayShutdown\(\{[^}]*schedulers: \[[^\]]*\bworkflowScheduler\b/);
    const shutdown = stripComments(
      await read("packages/gateway/src/gateway-main/gateway-shutdown.ts"),
    );
    expect(shutdown).toContain(
      "await Promise.all(d.schedulers.map((s) => attempt(() => s?.retire())));",
    );
    // Started only after the socket is serving.
    expect(src.indexOf("workflowScheduler?.start()")).toBeGreaterThan(
      src.indexOf("await platform.ipc.start()"),
    );
  });

  test("workflow.resume is local-only and beyond any peer's write grant; unscheduling is a write method", async () => {
    const { checkLanMethodAllowed } = await import("../ipc/lan-rpc.ts");
    const peer = { peerId: "p", writeAllowed: true };
    expect(() => checkLanMethodAllowed("workflow.resume", peer)).toThrow(/not callable over LAN/);
    expect(() =>
      checkLanMethodAllowed("workflow.unschedule", { ...peer, writeAllowed: false }),
    ).toThrow(/ERR_LAN_WRITE_FORBIDDEN/);
    const rust = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    expect(rust).toMatch(/^\s*"workflow\.scheduleList",\s*$/m);
    expect(rust).not.toMatch(/^\s*"workflow\.resume",\s*$/m);
    expect(rust).not.toMatch(/^\s*"workflow\.unschedule",\s*$/m);
  });

  test("a schedule is set only through workflow.save from an owner write kind, cli or ui (the kind comes from the server)", async () => {
    const dispatch = await read("packages/gateway/src/ipc/server/dispatchers/automation-rpcs.ts");
    expect(dispatch).toMatch(/clientKind:\s*ctx\.getClientKind\(clientId\)/);
    const sched = stripComments(await read("packages/gateway/src/automation/workflow-schedule.ts"));
    expect(sched).toMatch(/if \(!isOwnerWriteKind\(input\.clientKind\)\)/);
  });
});

describe("I55 SA5 — approval learning only suggests: it never creates, widens or approves a rule", () => {
  test("the learning pass and its store name no rule writer, no owner prompt and no executor", async () => {
    for (const rel of [
      "packages/gateway/src/standing/approval-learning.ts",
      "packages/gateway/src/standing/standing-suggestion-store.ts",
    ]) {
      const src = stripComments(await read(rel));
      for (const forbidden of [
        /\binsertRule\b/,
        /\bresumeRule\b/,
        /\bclaimFire\b/,
        /\bToolExecutor\b/,
        /\baskOwner\b/,
        /standing\.rule\.create/,
        /\bstanding_rule\b/,
      ]) {
        expect(src, `${rel} ${String(forbidden)}`).not.toMatch(forbidden);
      }
    }
  });

  test("reaching the threshold with hand approvals leaves no rule; a --yes or scripted answer earns nothing", async () => {
    const { appendAuditEntry } = await import("../db/audit-chain.ts");
    const { learnFromStepRun } = await import("../standing/approval-learning.ts");
    const { listSuggestions } = await import("../standing/standing-suggestion-store.ts");
    const { listRules } = await import("../standing/standing-rule-store.ts");
    const run = async (source: string): Promise<{ suggestions: number; rules: number }> => {
      const db = new Database(":memory:");
      runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
      for (let i = 0; i < 5; i += 1) {
        const r = {
          runId: `r${String(i)}`,
          workflowId: "wf",
          workflowSha256: "a".repeat(64),
          stepIndex: 1,
          actionType: "gmail.thread.archive",
          workflowName: "w",
          stepLabel: "s",
          ruleEligibleGuard: true,
          trigger: "owner_cli" as const,
          startedAt: 1,
        };
        appendAuditEntry(db, {
          actionType: r.actionType,
          hitlStatus: "approved",
          actionJson: JSON.stringify({
            action: {
              type: r.actionType,
              provenance: {
                kind: "owner_workflow",
                workflowId: r.workflowId,
                workflowSha256: r.workflowSha256,
                stepIndex: r.stepIndex,
                runId: r.runId,
              },
            },
            answerSource: source,
          }),
          timestamp: 2,
        });
        learnFromStepRun(db, r, {
          enabled: () => true,
          suggestAfter: () => 5,
          currentSha: () => r.workflowSha256,
        });
      }
      return { suggestions: listSuggestions(db, "open").length, rules: listRules(db).length };
    };
    expect(await run("human")).toEqual({ suggestions: 1, rules: 0 });
    for (const source of ["auto", "script", "unknown", "delegate", "remote"]) {
      expect(await run(source), source).toEqual({ suggestions: 0, rules: 0 });
    }
  });

  test("accepting a suggestion is the same owner approval: a non-human answer or a decline creates no rule", async () => {
    const { openSuggestion, getSuggestion } = await import(
      "../standing/standing-suggestion-store.ts"
    );
    const { listRules } = await import("../standing/standing-rule-store.ts");
    for (const reason of ["not_human", "declined"] as const) {
      const db = i55FreshDb();
      const wf = i55SeedWorkflow(db);
      const s = openSuggestion(
        db,
        { workflowId: wf.id, workflowSha256: wf.sha, stepIndex: 1 },
        5,
        i55Now,
      );
      const ctx = {
        db,
        callerKind: "cli" as const,
        policyAllows: () => true,
        askOwner: async () => ({ approved: false as const, reason }),
        recordNarrowing: () => {},
        frozenHitl: (t: string) => HITL_REQUIRED.has(t),
        now: () => i55Now,
      };
      await expect(
        dispatchStandingRpc("standing.create", { fromSuggestion: s?.id }, ctx),
      ).rejects.toBeInstanceOf(Error);
      expect(listRules(db)).toHaveLength(0);
      expect(getSuggestion(db, s?.id ?? "")?.status).toBe("open");
    }
  });

  test("the renderer allowlist names suggestions and dismissSuggestion, and still not create", async () => {
    const rust = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    for (const m of ["suggestions", "dismissSuggestion"]) {
      expect(rust).toMatch(new RegExp(`^\\s*"standing\\.${m}",\\s*$`, "m"));
    }
    expect(rust).not.toMatch(/^\s*"standing\.create",\s*$/m);
  });

  test("the runner reaches the pass only through the optional learning config; gateway-main builds it behind the demo flag", async () => {
    const runner = stripComments(await read("packages/gateway/src/automation/workflow-runner.ts"));
    expect(runner).toMatch(/p\.learning === undefined/);
    const main = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    expect(main).toMatch(
      /learning:\s*buildLearningConfig\(\{\s*demo:\s*platform\.paths\.demo === true/,
    );
    const cfg = stripComments(await read("packages/gateway/src/standing/learning-config.ts"));
    expect(cfg).toMatch(/if \(src\.demo\) return false/);
    expect(cfg).toContain("isStandingApprovalsEnabled(");
  });

  test("the two learning tables exist at V90 and the lockoff default is the SA3 accessor (absent = off)", async () => {
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(90);
    const { buildLearningConfig } = await import("../standing/learning-config.ts");
    expect(buildLearningConfig({ demo: false, configDir: "x" }).enabled()).toBe(false);
  });
});

describe("I55 — a workflow `when` guard only removes runs and can never widen a rule (workflow conditionals)", () => {
  // The behavioural proofs (a not-taken rule-covered write dispatches, asks and claims nothing; an
  // edited guard changes the hash; every absence-satisfiable guard is refused at rule creation,
  // resume and learning; a resume whose guard lapsed stops) are in
  // `automation/workflow-runner-guards.test.ts` and `ipc/standing-rpc-guard.test.ts`, through the
  // real runner, executor, ledger and store. These are the structural pins.
  test("the approval check never reads a guard and the guard module imports only types and the sanitiser", async () => {
    const step = await read("packages/gateway/src/engine/standing-rule-step.ts");
    expect(/\.\s*when\b|\bwhen\s*[:,}]|workflow-guard|\bguardRequiresPresence\b/.test(step)).toBe(
      false,
    );
    const guard = await read("packages/gateway/src/automation/workflow-guard.ts");
    const specs = [...guard.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(specs.sort()).toEqual(
      ["../connectors/connector-writes/sanitise.ts", "./workflow-steps.ts"].sort(),
    );
  });

  test("rule creation, rule resume and the learner all consult the one presence definition", async () => {
    const derive = await read("packages/gateway/src/standing/standing-rule-derive.ts");
    expect(derive).toContain("guardRequiresPresence(step.when)");
    const rpc = await read("packages/gateway/src/ipc/standing-rpc.ts");
    expect(rpc).toContain("guardRequiresPresence(step.when)");
    const runner = await read("packages/gateway/src/automation/workflow-runner.ts");
    expect(runner).toContain("ruleEligibleGuard: guardRequiresPresence(step.when)");
    const learning = await read("packages/gateway/src/standing/approval-learning.ts");
    expect(learning).toContain('if (!run.ruleEligibleGuard) return { kind: "off" };');
  });

  test("a guard is decided before an action exists: the runner evaluates it ahead of the write step and the model step", async () => {
    const runner = await read("packages/gateway/src/automation/workflow-runner.ts");
    const at = (needle: string): number => runner.indexOf(needle);
    expect(at("decideGuard(p, runId, stepIndex, step, state)")).toBeGreaterThan(-1);
    expect(at("decideGuard(p, runId, stepIndex, step, state)")).toBeLessThan(
      at("executeRunStep(p, runId, stepIndex, step, state.outputs)"),
    );
    expect(at("decideGuard(p, runId, stepIndex, step, state)")).toBeLessThan(
      at("await executeWriteStep(p, runId, stepIndex, step, state, decided.evaluation)"),
    );
  });

  test("a guarded write step is built only from a guard that held (fail closed in depth)", async () => {
    const ws = await read("packages/gateway/src/automation/workflow-write-step.ts");
    expect(ws).toContain("run.guard?.holds !== true");
  });
});
