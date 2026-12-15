/**
 * Phase 12 slice 5 (T8): the owner's security triage executor, over the REAL `ToolExecutor`, real SQLite
 * (the audit rows) and a fake dispatcher. The owner's action carries no origin (`cli`), so the before-read
 * runs only because the runner reads for every origin; the prompt shows the prior state through the row's
 * `select`; only a person's yes approves (a `--yes`, a script or a delegate becomes a decline); no
 * delegation, no standing rules, no capture observer.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { EgressEntry } from "../egress/egress-record.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type ConsentCoordinator, humanOnlyConsent } from "../ipc/consent.ts";
import { isBeforeReadActionType } from "./before-state.ts";
import { buildSecurityTriageExecutor } from "./run-ask.ts";
import type { AnswerSource, ConnectorDispatcher, PlannedAction } from "./types.ts";

const TRIAGE: PlannedAction = {
  type: "semgrep.finding.triage",
  payload: {
    mcpToolId: "semgrep_finding_triage",
    input: { findingId: 42, state: "ignored", reason: "false_positive", note: "not reachable" },
  },
};
const SEMGREP_BEFORE = {
  status: "open",
  triage_state: "reviewing",
  triage_reason: "acceptable_risk",
};

const TRANSITION: PlannedAction = {
  type: "sonarqube.issue.transition",
  payload: {
    mcpToolId: "sonarqube_issue_transition",
    input: { issueKey: "AX-1", transition: "falsepositive" },
  },
};

let db: Database;
let localIndex: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
});
afterEach(() => {
  db.close();
});

type Harness = {
  readonly executor: ReturnType<typeof buildSecurityTriageExecutor>;
  readonly prompts: string[];
  readonly dispatched: PlannedAction[];
  readonly egress: EgressEntry[];
  nonHuman(): number;
};

function harness(answer: { approved: boolean; source: AnswerSource }, before: unknown): Harness {
  const prompts: string[] = [];
  const dispatched: PlannedAction[] = [];
  const egress: EgressEntry[] = [];
  let nonHuman = 0;
  const inner: ConsentCoordinator = {
    requestConsent: async (_c, p) => {
      prompts.push(p.prompt);
      return { approved: answer.approved, answerSource: answer.source };
    },
    requestConfirmedConsent: async (_c, p) => {
      prompts.push(p.prompt);
      return { approved: answer.approved, typed: p.confirmText, answerSource: answer.source };
    },
    rejectAllPending(): void {},
    pendingCount: () => 0,
  };
  const dispatcher: ConnectorDispatcher = {
    async dispatch(action) {
      dispatched.push(action);
      return isBeforeReadActionType(action.type) ? before : { ok: true };
    },
  };
  const executor = buildSecurityTriageExecutor({
    clientId: "cli-1",
    consentCoordinator: humanOnlyConsent(inner, () => {
      nonHuman += 1;
    }),
    localIndex,
    dispatcher,
    egressSink: { append: (e) => egress.push(e) },
    previewCredentialFor: () => "team",
    getTribalKbConfig: () => undefined,
  });
  return { executor, prompts, dispatched, egress, nonHuman: () => nonHuman };
}

function auditOf(actionType: string): { hitl_status: string; action_json: string }[] {
  return db
    .query("SELECT hitl_status, action_json FROM audit_log WHERE action_type = ?")
    .all(actionType) as { hitl_status: string; action_json: string }[];
}

describe("buildSecurityTriageExecutor", () => {
  test("an owner (no-origin) triage runs the before-read, shows the prior state in the prompt, then the write", async () => {
    const h = harness({ approved: true, source: "human" }, SEMGREP_BEFORE);
    const out = await h.executor.execute(TRIAGE);
    expect(out.status).toBe("ok");
    expect(h.dispatched.map((a) => a.type)).toEqual([
      "semgrep.before.read",
      "semgrep.finding.triage",
    ]);
    // The read carries the reader's args only (no `issue_type` when the input has none).
    expect(h.dispatched[0]?.payload?.["input"]).toEqual({ findingId: 42 });
    expect(h.prompts).toHaveLength(1);
    const prompt = h.prompts[0] as string;
    expect(prompt).toContain("Triage state");
    expect(prompt).toContain("reviewing");
    expect(prompt).toContain("acceptable_risk");
    expect(prompt).toContain("not reachable");
    // Each dispatch has its own egress row, the read first (I29).
    expect(h.egress).toHaveLength(2);
    const rows = auditOf("semgrep.finding.triage");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("approved");
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({ answerSource: "human" });
  });

  for (const source of ["auto", "script", "delegate", "remote", "unknown"] as const) {
    test(`a ${source} approval is a decline: the write never reaches the vendor`, async () => {
      const h = harness({ approved: true, source }, SEMGREP_BEFORE);
      const out = await h.executor.execute(TRIAGE);
      expect(out.status).toBe("rejected");
      expect(h.nonHuman()).toBe(1);
      expect(h.dispatched.map((a) => a.type)).toEqual(["semgrep.before.read"]);
      const rows = auditOf("semgrep.finding.triage");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.hitl_status).toBe("rejected");
      expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({ answerSource: source });
    });
  }

  test("a person's no is a rejection recorded with its answer source; only the read was dispatched", async () => {
    const h = harness({ approved: false, source: "human" }, SEMGREP_BEFORE);
    expect((await h.executor.execute(TRIAGE)).status).toBe("rejected");
    expect(h.nonHuman()).toBe(0);
    expect(h.dispatched.map((a) => a.type)).toEqual(["semgrep.before.read"]);
    expect(JSON.parse(auditOf("semgrep.finding.triage")[0]?.action_json ?? "{}")).toMatchObject({
      answerSource: "human",
    });
  });

  test("the SonarQube guard refuses an issue already closed before any prompt, for an owner action too", async () => {
    const h = harness(
      { approved: true, source: "human" },
      { status: "CLOSED", resolution: "FIXED" },
    );
    const out = await h.executor.execute(TRANSITION);
    expect(out.status).toBe("rejected");
    expect(h.prompts).toEqual([]);
    expect(h.dispatched.map((a) => a.type)).toEqual(["sonarqube.before.read"]);
  });
});

describe("its construction (T8, I20, I55)", () => {
  const src = readFileSync(join(import.meta.dir, "run-ask.ts"), "utf8");
  const bodyOf = (head: string): string => {
    const at = src.indexOf(head);
    expect(at, head).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf("\n}\n", at));
  };

  test("the builder is a one-line call of its private carrier on the asking client's channel", () => {
    const builder = bodyOf("export function buildSecurityTriageExecutor(");
    expect(builder).toContain(
      "return newSecurityTriageExecutor(p, bindConsentChannel(p.consentCoordinator, p.clientId));",
    );
    expect(builder).not.toContain("createBeforeStateRunner");
  });

  test("the carrier: no delegation, reads every origin, no capture observer, no standing rules, never unattended", () => {
    const carrier = bodyOf("function newSecurityTriageExecutor(");
    // `newExecutorOnChannel(p, consent, undefined, …)`: the third argument is the delegation (none).
    expect(carrier).toMatch(/newExecutorOnChannel\(\s*p,\s*consent,\s*undefined,/);
    expect(carrier).toContain("readsEveryOrigin: true");
    for (const absent of ["onCaptured", "standingRules", "unattended", "dryRun", "delegation"]) {
      expect(carrier, absent).not.toContain(absent);
    }
  });

  test("both sit inside the I55 census span (buildModelWriteExecutor … buildWorkflowWriteExecutor)", () => {
    const start = src.indexOf("export function buildModelWriteExecutor(");
    const end = src.indexOf("export function buildWorkflowWriteExecutor(");
    for (const head of [
      "export function buildSecurityTriageExecutor(",
      "function newSecurityTriageExecutor(",
    ]) {
      const at = src.indexOf(head);
      expect(at, head).toBeGreaterThan(start);
      expect(at, head).toBeLessThan(end);
    }
  });
});
