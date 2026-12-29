import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { QuestionEnd } from "../util/question-end.ts";
import {
  answerFederatedPreflight,
  appendPreflightAudit,
  type InboundPreflight,
  type PreflightGateCtx,
} from "./preflight-gate.ts";

function makeCtx(over: Partial<PreflightGateCtx> = {}): {
  audits: string[];
  ctx: PreflightGateCtx;
} {
  const audits: string[] = [];
  const ctx: PreflightGateCtx = {
    isPeerGranted: () => true,
    resolveCommand: () => ({ command: "bun", args: ["test"], cwd: "/srv/x", timeoutSeconds: 60 }),
    requestApproval: async () => "approved",
    approvalWindowMs: 30_000,
    runCommand: async () => ({ passed: true, summary: "42 passed", durationMs: 12 }),
    audit: (e) => audits.push(e.decision),
    ...over,
  };
  return { audits, ctx };
}

const req: InboundPreflight = {
  peerId: "peer:a",
  namespace: "project:zurich",
  ref: "HEAD~1..HEAD",
  changedSurface: ["api.ts"],
  purpose: "merge",
};

describe("answerFederatedPreflight (I24)", () => {
  it("runs the configured command after approval and returns leak-proof ok", async () => {
    const { ctx, audits } = makeCtx();
    const r = await answerFederatedPreflight(ctx, req);
    expect(r).toEqual({ kind: "ok", passed: true, summary: "42 passed" });
    expect(audits).toContain("answered");
  });

  it("never spawns before approval; a denied approval → denied, zero run", async () => {
    let ran = false;
    const { ctx } = makeCtx({
      requestApproval: async () => "denied",
      runCommand: async () => {
        ran = true;
        return { passed: true, summary: "", durationMs: 0 };
      },
    });
    const r = await answerFederatedPreflight(ctx, req);
    expect(r).toEqual({ kind: "error", error: "denied" });
    expect(ran).toBe(false);
  });

  it("nobody answered: says so, never a no, and runs nothing", async () => {
    let ran = false;
    const { ctx, audits } = makeCtx({
      requestApproval: async () => "no_answer",
      runCommand: async () => {
        ran = true;
        return { passed: true, summary: "", durationMs: 0 };
      },
    });
    expect(await answerFederatedPreflight(ctx, req)).toEqual({ kind: "error", error: "no_answer" });
    expect(audits).toEqual(["no_answer"]);
    expect(ran).toBe(false);
  });

  it("the asker hung up between the owner's yes and the run: nothing runs", async () => {
    let ran = false;
    const gone = new AbortController();
    const { ctx, audits } = makeCtx({
      requestApproval: async () => {
        gone.abort();
        return "approved";
      },
      runCommand: async () => {
        ran = true;
        return { passed: true, summary: "", durationMs: 0 };
      },
    });
    const r = await answerFederatedPreflight(ctx, { ...req, gone: gone.signal });
    expect(r).toEqual({ kind: "error", error: "no_answer" });
    expect(audits).toEqual(["no_answer"]);
    expect(ran).toBe(false);
  });

  it("the owner is asked for the own window, or for less when the asker waits less, the run included", async () => {
    const ends: QuestionEnd[] = [];
    const HOUR = 3_600_000;
    const { ctx } = makeCtx({
      approvalWindowMs: HOUR,
      resolveCommand: () => ({ command: "bun", args: [], cwd: "/srv/x", timeoutSeconds: 1800 }),
      requestApproval: async (_input, end) => {
        ends.push(end);
        return "denied";
      },
    });
    const gone = new AbortController().signal;
    await answerFederatedPreflight(ctx, req);
    await answerFederatedPreflight(ctx, { ...req, waitMs: 40 * 60_000, gone });
    await answerFederatedPreflight(ctx, { ...req, waitMs: "forever" });
    expect(ends).toEqual([
      { ms: HOUR, gone: undefined },
      { ms: 10 * 60_000 - 5_000, gone },
      { ms: HOUR, gone: undefined },
    ]);
  });

  it("IGNORES a caller-supplied command field — only the configured command runs", async () => {
    const seen: string[] = [];
    const { ctx } = makeCtx({
      runCommand: async (cfg) => {
        seen.push(cfg.command);
        return { passed: true, summary: "", durationMs: 0 };
      },
    });
    await answerFederatedPreflight(ctx, {
      ...req,
      ...({ command: "rm -rf /", cmd: "evil", args: ["x"] } as object),
    } as InboundPreflight);
    expect(seen).toEqual(["bun"]);
  });

  it("no configured command → not_configured, zero approval, zero run", async () => {
    let asked = false;
    const { ctx } = makeCtx({
      resolveCommand: () => undefined,
      requestApproval: async () => {
        asked = true;
        return "approved";
      },
    });
    const r = await answerFederatedPreflight(ctx, req);
    expect(r).toEqual({ kind: "error", error: "not_configured" });
    expect(asked).toBe(false);
  });

  it("ungranted peer → opaque no_grant, zero approval", async () => {
    let asked = false;
    const { ctx } = makeCtx({
      isPeerGranted: () => false,
      requestApproval: async () => {
        asked = true;
        return "approved";
      },
    });
    expect(await answerFederatedPreflight(ctx, req)).toEqual({ kind: "error", error: "no_grant" });
    expect(asked).toBe(false);
  });

  it("invalid ref / oversized surface → no_grant BEFORE approval", async () => {
    let asked = false;
    const { ctx } = makeCtx({
      requestApproval: async () => {
        asked = true;
        return "approved";
      },
    });
    expect((await answerFederatedPreflight(ctx, { ...req, ref: "bad ref;rm" })).kind).toBe("error");
    expect(
      (await answerFederatedPreflight(ctx, { ...req, changedSurface: Array(201).fill("a") })).kind,
    ).toBe("error");
    expect(asked).toBe(false);
  });

  it("identity-invalid → opaque no_grant", async () => {
    const { ctx } = makeCtx({ identity: { enabled: true, isOperatorValid: () => false } });
    expect(await answerFederatedPreflight(ctx, req)).toEqual({ kind: "error", error: "no_grant" });
  });
});

describe("appendPreflightAudit", () => {
  it("records silence as a refusal of its own, apart from the owner's no", () => {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 38);
    for (const decision of ["denied", "no_answer", "not_configured"] as const) {
      appendPreflightAudit(db, { decision, peerId: "peer:a", namespace: "n" });
    }
    const rows = db.query("SELECT action_type, hitl_status FROM audit_log ORDER BY id").all();
    expect(rows).toEqual([
      { action_type: "federation.preflight.denied", hitl_status: "rejected" },
      { action_type: "federation.preflight.no_answer", hitl_status: "rejected" },
      { action_type: "federation.preflight.not_configured", hitl_status: "not_required" },
    ]);
    db.close();
  });
});
