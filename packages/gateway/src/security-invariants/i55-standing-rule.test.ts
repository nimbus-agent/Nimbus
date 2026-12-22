import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  archiveAction as i55ArchiveAction,
  NOW as i55Now,
} from "../connectors/connector-writes/standing-fixtures.test-helpers.ts";
import {
  BREAKERS as I55_BREAKERS,
  type Scenario as I55Scenario,
  aimAtRow as i55AimAtRow,
  baseScenario as i55BaseScenario,
  ruleCounters as i55Counters,
  openDeps as i55OpenDeps,
  setRuleColumn as i55SetRuleColumn,
} from "../connectors/connector-writes/standing-scenarios.test-helpers.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { verifyAuditChain } from "../db/audit-verify.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { verifyEgressChain } from "../egress/egress-verify.ts";
import { type ExecutorPolicyDep, NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createStandingRuleDeps } from "../standing/standing-rule-capability.ts";
import {
  getRule as i55GetRule,
  listFires as i55ListFires,
} from "../standing/standing-rule-store.ts";

// ---------------------------------------------------------------------------------------------
// I55 — the standing-approval taint barrier (Phase 10 SA3)
// ---------------------------------------------------------------------------------------------
describe("I55 — a standing rule approves a write only inside approvalPhase, for an exactly matching owner-workflow action", () => {
  type Seen = {
    prompts: number;
    confirmPrompts: number;
    dispatched: string[];
    auditAtDispatch: number;
    egressAtDispatch: number;
  };

  /** A real executor, a real audit chain and a real egress ledger over the scenario's database. */
  function liveExecutor(
    s: I55Scenario,
    opts: {
      readonly answer?: { approved: boolean; answerSource: "human" | "auto" };
      readonly withRules?: boolean;
      readonly failAudit?: boolean;
      readonly writeTable?: ConstructorParameters<typeof ToolExecutor>[8];
      readonly policy?: ExecutorPolicyDep;
    } = {},
  ): { exec: ToolExecutor; seen: Seen } {
    const seen: Seen = {
      prompts: 0,
      confirmPrompts: 0,
      dispatched: [],
      auditAtDispatch: -1,
      egressAtDispatch: -1,
    };
    const answer = opts.answer ?? { approved: false, answerSource: "human" as const };
    const countRows = (table: string): number =>
      (s.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          seen.prompts += 1;
          return answer;
        },
        requestConfirmedApproval: async () => {
          seen.confirmPrompts += 1;
          return { approved: false, typed: "", answerSource: "human" as const };
        },
      },
      {
        recordAudit: (e) => {
          if (opts.failAudit === true) throw new Error("audit append failed");
          appendAuditEntry(s.db, e);
        },
      },
      {
        dispatch: async (a) => {
          seen.dispatched.push(a.type);
          seen.auditAtDispatch = countRows("audit_log");
          seen.egressAtDispatch = countRows("egress_ledger");
          return { ok: true };
        },
      },
      undefined,
      makeEgressSink(s.db),
      opts.policy ?? NO_POLICY_OVERLAY,
      undefined,
      opts.withRules === false ? {} : { standingRules: s.deps },
      opts.writeTable,
    );
    return { exec, seen };
  }

  const auditRows = (db: Database): Array<{ hitl_status: string; action_json: string }> =>
    db.query("SELECT hitl_status, action_json FROM audit_log ORDER BY id").all() as Array<{
      hitl_status: string;
      action_json: string;
    }>;

  test("a matching action dispatches with ZERO consent calls and one standing_approved audit row and egress row carrying the fire id", async () => {
    const s = i55BaseScenario();
    const { exec, seen } = liveExecutor(s);
    const out = await exec.execute(s.action);
    expect(out).toEqual({ status: "ok", result: { ok: true } });
    expect(seen.prompts).toBe(0);
    expect(seen.confirmPrompts).toBe(0);
    expect(seen.dispatched).toEqual(["gmail.thread.archive"]);
    // I29: the audit row and the egress row were appended BEFORE the dispatch.
    expect(seen.auditAtDispatch).toBe(1);
    expect(seen.egressAtDispatch).toBe(1);
    const rows = auditRows(s.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("standing_approved");
    const fires = i55ListFires(s.db, s.rule.id);
    expect(fires).toHaveLength(1);
    const fireId = fires[0]?.fireId as string;
    const audited = JSON.parse(rows[0]?.action_json ?? "{}") as {
      standingRule: { ruleId: string; fireId: string; matchedScopeSha256: string };
      action: { provenance?: { fieldSources?: unknown } };
    };
    expect(audited.standingRule).toEqual({
      ruleId: s.rule.id,
      fireId,
      matchedScopeSha256: fires[0]?.matchedScopeSha256 as string,
    });
    // The row names the workflow run, never the field sources the check reads.
    expect(audited.action.provenance?.fieldSources).toBeUndefined();
    const egress = s.db
      .query("SELECT hitl_status, result_status, payload_summary FROM egress_ledger")
      .all() as Array<{ hitl_status: string; result_status: string; payload_summary: string }>;
    expect(egress).toHaveLength(1);
    expect(egress[0]?.hitl_status).toBe("standing_approved");
    expect(egress[0]?.result_status).toBe("authorized");
    expect(egress[0]?.payload_summary).toContain(fireId);
    expect(i55GetRule(s.db, s.rule.id)?.actionsUsed).toBe(1);
    // Both hash chains verify with the new status in them.
    expect(verifyAuditChain(new LocalIndex(s.db), { fromId: 0 }).ok).toBe(true);
    expect(verifyEgressChain(s.db, 0).ok).toBe(true);
  });

  test("every independent clause, broken alone on an otherwise matching action, ends in the owner's prompt and claims nothing", async () => {
    // The wave 4 breaker is the one prompt the executor makes a typed confirmation of.
    for (const breaker of I55_BREAKERS) {
      if (breaker.name === "HITL only by an org policy require") continue; // its own test below
      const s = i55BaseScenario();
      breaker.apply(s);
      const before = i55Counters(s);
      const { exec, seen } = liveExecutor(s);
      const out = await exec.execute(s.action);
      expect(out.status, breaker.name).toBe("rejected");
      // A bound row (I54) and a tool named under another row's type (I53) are refused at the gate
      // before anyone is asked; every other clause ends in the owner's prompt (the wave 4 row's is
      // the typed confirmation).
      const refusedBeforePrompt = ["a bound row", "mcpToolId names another row's tool"];
      if (!refusedBeforePrompt.includes(breaker.name)) {
        expect(seen.prompts + seen.confirmPrompts, breaker.name).toBeGreaterThanOrEqual(1);
      }
      expect(seen.dispatched, breaker.name).toEqual([]);
      expect(
        auditRows(s.db).map((r) => r.hitl_status),
        breaker.name,
      ).not.toContain("standing_approved");
      if (breaker.name !== "an exhausted ceiling")
        expect(i55Counters(s), breaker.name).toEqual(before);
    }
  });

  test("a type that is HITL only because org policy requires it is not standing-approved", async () => {
    const s = i55BaseScenario();
    const synthetic = {
      toolId: "synthetic_write",
      actionType: "synthetic.thing.write",
      transport: "mesh",
      wave: 2,
    } as const;
    i55AimAtRow(s, synthetic, { a: "b" });
    const { exec, seen } = liveExecutor(s, {
      writeTable: { rows: [synthetic], prepareToolIds: new Set<string>() },
      policy: { isHitlRequiredByPolicy: (t: string) => t === "synthetic.thing.write" },
    });
    expect((await exec.execute(s.action)).status).toBe("rejected");
    expect(seen.prompts).toBe(1);
    expect(seen.dispatched).toEqual([]);
  });

  test("outside the rule's window, by hour and by weekday, the owner is asked", async () => {
    const window = { days: [1, 2, 3, 4, 5], from: "09:00", to: "10:00", tz: "UTC" };
    for (const at of [Date.UTC(2026, 10, 11, 10, 0), Date.UTC(2026, 10, 14, 9, 30)]) {
      const s = i55BaseScenario({ window });
      s.deps = i55OpenDeps(s.db, { now: () => at });
      const { exec, seen } = liveExecutor(s);
      expect((await exec.execute(s.action)).status).toBe("rejected");
      expect(seen.prompts).toBe(1);
      expect(i55Counters(s)).toEqual({ used: 0, fires: 0 });
    }
    const s = i55BaseScenario({ window });
    s.deps = i55OpenDeps(s.db, { now: () => Date.UTC(2026, 10, 11, 9, 30) });
    const { exec, seen } = liveExecutor(s);
    expect((await exec.execute(s.action)).status).toBe("ok");
    expect(seen.prompts).toBe(0);
  });

  test("a constant whose dispatched value differs from the rule's constant asks the owner; key order is irrelevant", async () => {
    const s = i55BaseScenario({ variant: "const" });
    s.action = {
      ...s.action,
      payload: { mcpToolId: "gmail_thread_archive", input: { threadId: "T-other" } },
    };
    const { exec, seen } = liveExecutor(s);
    expect((await exec.execute(s.action)).status).toBe("rejected");
    expect(seen.prompts).toBe(1);
    const t = i55BaseScenario({ variant: "const" });
    i55SetRuleColumn(t, "scope_json", JSON.stringify({ threadId: { const: { a: 1, b: 2 } } }));
    t.action = {
      ...t.action,
      payload: { mcpToolId: "gmail_thread_archive", input: { threadId: { b: 2, a: 1 } } },
    };
    const again = liveExecutor(t);
    expect((await again.exec.execute(t.action)).status).toBe("ok");
    expect(again.seen.prompts).toBe(0);
  });

  test("a door refusal on the actual input (a null optional field, a calendar time without its zone) asks the owner", async () => {
    for (const bad of [{ timeZone: null }, { startDateTime: "tomorrow at ten" }]) {
      const s = i55BaseScenario({ variant: "calendar" });
      s.deps = createStandingRuleDeps({
        db: s.db,
        enforcedPolicy: () => ({ capabilitiesDisabled: new Set(), chatops: [] }) as never,
        getTribalKbConfig: () => undefined,
        now: () => i55Now,
      });
      const payload = s.action.payload as { input: Record<string, unknown> };
      const input = { ...payload.input, ...bad };
      const scope = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, { const: v }]));
      i55SetRuleColumn(s, "scope_json", JSON.stringify(scope));
      s.action = { ...s.action, payload: { ...payload, input } };
      const { exec, seen } = liveExecutor(s);
      expect((await exec.execute(s.action)).status, JSON.stringify(bad)).toBe("rejected");
      expect(seen.prompts).toBe(1);
      expect(i55Counters(s)).toEqual({ used: 0, fires: 0 });
    }
  });

  test("a policy with standing approvals locked off, or no policy accessor at all, never fires a rule", async () => {
    for (const enforced of [
      undefined,
      () => undefined,
      () => ({ capabilitiesDisabled: new Set(["standing_approvals"]) }),
    ]) {
      const s = i55BaseScenario();
      s.deps = createStandingRuleDeps({
        db: s.db,
        enforcedPolicy: enforced as never,
        getTribalKbConfig: () => undefined,
        now: () => i55Now,
      });
      const { exec, seen } = liveExecutor(s);
      expect((await exec.execute(s.action)).status).toBe("rejected");
      expect(seen.prompts).toBe(1);
    }
  });

  test("two concurrent claims with one action left: exactly one standing_approved, the other is asked", async () => {
    const s = i55BaseScenario();
    i55SetRuleColumn(s, "max_actions", 1);
    const a = liveExecutor(s, { answer: { approved: true, answerSource: "human" } });
    const b = liveExecutor(s, { answer: { approved: true, answerSource: "human" } });
    const second = i55ArchiveAction(s.wf, { threadId: "thread-2" });
    const [r1, r2] = await Promise.all([a.exec.execute(s.action), b.exec.execute(second)]);
    expect(r1.status).toBe("ok");
    expect(r2.status).toBe("ok");
    const statuses = auditRows(s.db)
      .map((r) => r.hitl_status)
      .sort();
    expect(statuses).toEqual(["approved", "standing_approved"]);
    expect(a.seen.prompts + b.seen.prompts).toBe(1);
    expect(i55Counters(s)).toEqual({ used: 1, fires: 1 });
  });

  test("a failed audit append dispatches nothing and the claim stays consumed (stated bound)", async () => {
    const s = i55BaseScenario();
    const { exec, seen } = liveExecutor(s, { failAudit: true });
    await expect(exec.execute(s.action)).rejects.toThrow("audit append failed");
    expect(seen.dispatched).toEqual([]);
    expect(i55Counters(s)).toEqual({ used: 1, fires: 1 });
  });

  test("an executor built WITHOUT the standing-rule dependencies never standing-approves a perfectly matching action", async () => {
    const s = i55BaseScenario();
    const { exec, seen } = liveExecutor(s, { withRules: false });
    expect((await exec.execute(s.action)).status).toBe("rejected");
    expect(seen.prompts).toBe(1);
    expect(i55Counters(s)).toEqual({ used: 0, fires: 0 });
  });
});
