// packages/gateway/src/ipc/standing-rpc.ts
// `standing.*` — the owner's standing approval rules (Phase 10 SA3, I55, spec § 5.2).
//
//   standing.list | show | fires   reads (the desktop may call them: I7 allowlist);
//   standing.suggestions           the approval-learning suggestions still open (a read, Phase 10 SA5);
//   standing.pause | revoke        narrowing, no approval needed, each audited (desktop-callable);
//   standing.dismissSuggestion     narrowing too (SA5): audited, no approval, desktop-callable;
//   standing.create | resume       WIDENING: the connection must have declared kind `cli` (the local
//                                  socket's owner CLI), the org policy must allow standing approvals,
//                                  and the LOCAL owner approves the rule's exact text through an
//                                  executor built with NO delegation. The approval counts only when
//                                  the consent answer's source is `human`: `--yes` (`auto`), a script
//                                  (`script`) and an old client (`unknown`) are refused.
//                                  `create` also takes `{ fromSuggestion }` (SA5): the suggestion
//                                  names the workflow and step, and everything after that is this same
//                                  path, unchanged. A suggestion never creates, widens or approves.
// The whole `standing` namespace is in `FORBIDDEN_OVER_LAN` (I5); ChatOps, MCP and HTTP have no route.
//
// The rule's scope is DERIVED here from the stored workflow (`standing-rule-derive.ts`); the caller
// names only `{ workflow, step, days?, max?, window? }`. A bad request never reaches the prompt.

import type { Database } from "bun:sqlite";
import { guardRequiresPresence, guardRuleLines } from "../automation/workflow-guard.ts";
import { readImportSource } from "../automation/workflow-import-store.ts";
import { parseWorkflowSteps, workflowStepsSha256 } from "../automation/workflow-steps.ts";
import { dbTransaction } from "../db/write.ts";
import type { OwnerApproval } from "../engine/owner-only-approval.ts";
import { STANDING_APPROVALS_DISABLED_MESSAGE } from "../standing/standing-rule-capability.ts";
import { deriveRule, GUARD_ABSENCE_REASON } from "../standing/standing-rule-derive.ts";
import {
  insertRule,
  listRules,
  pauseRule,
  resumeRule,
  revokeRule,
} from "../standing/standing-rule-store.ts";
import {
  type RuleTextInput,
  renderRuleText,
  StandingRuleError,
} from "../standing/standing-rule-text.ts";
import type { StandingRule } from "../standing/standing-rule-types.ts";
import {
  dismissSuggestion,
  listSuggestions,
  markAccepted,
  markStale,
} from "../standing/standing-suggestion-store.ts";
import { recordOrEmpty } from "../util/json-object.ts";
import { sha256HexEqualConstantTime } from "../util/timing-safe-compare.ts";
import { codedRefusal } from "./_lib/coded-refusal.ts";
import { dispatchByMethod, type RpcMissOrHit } from "./_lib/dispatch-by-method.ts";
import type { RpcMethodError } from "./server/rpc-error.ts";
import {
  idOf,
  requireRule,
  requireSuggestion,
  type StandingRpcCtx,
  suggestionIdOf,
} from "./standing-rpc/context.ts";
import { currentWorkflowOf, firesOf, suggestionView, viewOf } from "./standing-rpc/views.ts";

export type { StandingRpcCtx } from "./standing-rpc/context.ts";

export type { OwnerApproval };

/** `create` and `resume` widen: local CLI only, and only while org policy allows. */
function requireWidening(ctx: StandingRpcCtx): void {
  if (ctx.callerKind !== "cli") {
    throw codedRefusal(
      "ERR_STANDING_CLI_ONLY",
      "a standing rule is created or resumed only from the owner's CLI on the local socket",
    );
  }
  if (!ctx.policyAllows()) {
    throw codedRefusal("ERR_STANDING_POLICY_DISABLED", STANDING_APPROVALS_DISABLED_MESSAGE);
  }
}

function refusalOf(approval: Extract<OwnerApproval, { approved: false }>): RpcMethodError {
  return approval.reason === "not_human"
    ? codedRefusal(
        "ERR_STANDING_NEEDS_HUMAN",
        "a standing rule is approved only by a person answering the prompt (not --yes and not a script)",
      )
    : codedRefusal("ERR_STANDING_DECLINED", "the rule was not approved");
}

/** Maps a derive-time refusal to the RPC error, leaving every other throw alone. */
function asRpcError(e: unknown): unknown {
  return e instanceof StandingRuleError ? codedRefusal("ERR_STANDING_REFUSED", e.message) : e;
}

/** Which suggestion a create came from (SA5): its id and the streak it was made at. */
type FromSuggestion = { readonly id: string; readonly streak: number };

/** What `create` needs once the workflow and step are known, whoever named them. */
type CreateRequest = {
  readonly workflow: string;
  readonly step: string | number;
  readonly days: unknown;
  readonly max: unknown;
  readonly window: unknown;
};

async function createRule(ctx: StandingRpcCtx, params: unknown): Promise<Record<string, unknown>> {
  requireWidening(ctx);
  const p = recordOrEmpty(params);
  if (p["fromSuggestion"] !== undefined) return createFromSuggestion(ctx, p);
  const workflow = p["workflow"];
  const step = p["step"];
  if (typeof workflow !== "string" || workflow.trim() === "") {
    throw codedRefusal("ERR_STANDING_REFUSED", "workflow must be the name of a saved workflow");
  }
  if (typeof step !== "string" && typeof step !== "number") {
    throw codedRefusal("ERR_STANDING_REFUSED", "step must be a step label or number");
  }
  return createFromRequest(ctx, {
    workflow: workflow.trim(),
    step,
    days: p["days"],
    max: p["max"],
    window: p["window"],
  });
}

/**
 * One added display line (I59): when the workflow's CURRENT content is what a signed bundle imported, the
 * rule prompt says where it came from. A display read only: eligibility never consults it (static D50(d)).
 */
function importedFromLine(
  db: Database,
  rule: { readonly workflowId: string; readonly workflowSha256: string },
): string[] {
  const src = readImportSource(db, rule.workflowId);
  if (src === null || !sha256HexEqualConstantTime(src.stepsSha256, rule.workflowSha256)) return [];
  const issued = new Date(src.issuedAt).toISOString();
  return [
    `This workflow was imported from ${src.signerFingerprint.slice(0, 12)}, issued ${issued}`,
    "",
  ];
}

/** The one path every rule takes: derive from the stored workflow, ask the owner, store. */
async function createFromRequest(
  ctx: StandingRpcCtx,
  req: CreateRequest,
  from?: FromSuggestion,
): Promise<Record<string, unknown>> {
  const now = (ctx.now ?? Date.now)();
  let derived: ReturnType<typeof deriveRule>;
  try {
    derived = deriveRule(
      ctx.db,
      { workflow: req.workflow, step: req.step, days: req.days, max: req.max, window: req.window },
      ctx.frozenHitl,
      now,
    );
  } catch (e) {
    throw asRpcError(e);
  }
  const lines = [...importedFromLine(ctx.db, derived.rule), ...renderRuleText(derived.text, now)];
  const approval = await ctx.askOwner({
    type: "standing.rule.create",
    payload: {
      workflowId: derived.rule.workflowId,
      workflowSha256: derived.rule.workflowSha256,
      stepIndex: derived.rule.stepIndex,
      toolId: derived.rule.toolId,
      expiresAt: derived.rule.expiresAt,
      maxActions: derived.rule.maxActions,
      ...(from === undefined ? {} : { suggestionId: from.id }),
      promptText: (from === undefined
        ? lines
        : [`Suggested after ${String(from.streak)} approvals in a row`, "", ...lines]
      ).join("\n"),
    },
  });
  if (!approval.approved) throw refusalOf(approval);
  const newRule = { ...derived.rule, approvalAuditId: approval.auditId };
  const rule =
    from === undefined
      ? insertRule(ctx.db, newRule)
      : commitFromSuggestion(ctx, newRule, from, now);
  return viewOf(ctx.db, rule, now);
}

/**
 * A rule made from a suggestion is stored only together with that suggestion's acceptance, in ONE
 * transaction: if the suggestion stopped being open while the owner was being asked (another
 * request accepted or dismissed it, or it went stale), the rule is not inserted and the request is
 * refused, so one suggestion can never yield two rules.
 */
function commitFromSuggestion(
  ctx: StandingRpcCtx,
  newRule: Parameters<typeof insertRule>[1],
  from: FromSuggestion,
  now: number,
): ReturnType<typeof insertRule> {
  const out = dbTransaction(ctx.db, (): ReturnType<typeof insertRule> | "stale" => {
    // The workflow may have been edited while the owner was asked: a rule for the old hash would
    // never fire, so the suggestion goes stale instead and no rule is made.
    const live = currentWorkflowOf(ctx.db, newRule.workflowId);
    if (live === undefined || !sha256HexEqualConstantTime(live.sha, newRule.workflowSha256)) {
      markStale(ctx.db, from.id, now);
      return "stale";
    }
    const rule = insertRule(ctx.db, newRule);
    if (!markAccepted(ctx.db, from.id, rule.id, now)) {
      throw codedRefusal(
        "ERR_SUGGESTION_NOT_OPEN",
        "the suggestion was accepted, dismissed or became stale while you were asked; no rule was created",
      );
    }
    return rule;
  });
  if (out === "stale") {
    throw codedRefusal(
      "ERR_SUGGESTION_STALE",
      "the workflow changed while you were asked; no rule was created. Run it again to earn a new suggestion",
    );
  }
  return out;
}

/** `create { fromSuggestion }`: the suggestion names the workflow and step; the rest is `createFromRequest`. */
async function createFromSuggestion(
  ctx: StandingRpcCtx,
  p: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (p["workflow"] !== undefined || p["step"] !== undefined) {
    throw codedRefusal(
      "ERR_STANDING_REFUSED",
      "name either a suggestion or a workflow and step, not both",
    );
  }
  const s = requireSuggestion(ctx.db, suggestionIdOf(p["fromSuggestion"]));
  if (s.status !== "open") {
    throw codedRefusal("ERR_STANDING_REFUSED", `that suggestion is ${s.status}, not open`);
  }
  const wf = currentWorkflowOf(ctx.db, s.workflowId);
  if (wf === undefined || !sha256HexEqualConstantTime(wf.sha, s.workflowSha256)) {
    markStale(ctx.db, s.id, (ctx.now ?? Date.now)());
    throw codedRefusal(
      "ERR_SUGGESTION_STALE",
      "the workflow changed since this was suggested; run it again to earn a new suggestion",
    );
  }
  return createFromRequest(
    ctx,
    {
      workflow: wf.name,
      step: s.stepIndex + 1,
      days: p["days"],
      max: p["max"],
      window: p["window"],
    },
    { id: s.id, streak: s.streak },
  );
}

/**
 * What a resume shows of the step's guard. A rule whose stored workflow still hashes to the rule's
 * carries the guard it was created under (the guard is inside the hash), which creation already
 * vetted: it is rendered, and re-checked (defence in depth: it can fail only if the store was
 * changed outside the owner's approval path). A rule whose workflow was edited since gets the
 * "edited" line and no guard.
 */
function resumeGuard(
  stepsJson: string | undefined,
  rule: StandingRule,
): { guardLines?: readonly string[]; workflowEdited?: true } {
  let steps: ReturnType<typeof parseWorkflowSteps> | undefined;
  try {
    steps = stepsJson === undefined ? undefined : parseWorkflowSteps(stepsJson);
  } catch {
    steps = undefined;
  }
  if (
    steps === undefined ||
    !sha256HexEqualConstantTime(workflowStepsSha256(steps), rule.workflowSha256)
  ) {
    return { workflowEdited: true };
  }
  const step = steps[rule.stepIndex];
  if (step?.kind !== "write" || step.when === undefined) return {};
  if (!guardRequiresPresence(step.when))
    throw codedRefusal("ERR_STANDING_GUARD", GUARD_ABSENCE_REASON);
  return { guardLines: guardRuleLines(step.when, steps) };
}

async function resumeOne(ctx: StandingRpcCtx, params: unknown): Promise<Record<string, unknown>> {
  requireWidening(ctx);
  const rule = requireRule(ctx.db, idOf(params));
  const now = (ctx.now ?? Date.now)();
  if (rule.revokedAt !== undefined) {
    throw codedRefusal("ERR_STANDING_REVOKED", "a revoked rule is final; create a new one");
  }
  if (rule.pausedAt === undefined)
    throw codedRefusal("ERR_STANDING_NOT_PAUSED", "the rule is not paused");
  const wf = ctx.db
    .query("SELECT name, steps_json FROM workflow WHERE id = ?")
    .get(rule.workflowId) as { name: string; steps_json: string } | null | undefined;
  const guard = resumeGuard(wf?.steps_json, rule);
  const text: RuleTextInput = {
    workflowName: wf?.name ?? rule.workflowId,
    workflowSha256: rule.workflowSha256,
    stepIndex: rule.stepIndex,
    stepLabel: `step ${String(rule.stepIndex + 1)}`,
    toolId: rule.toolId,
    actionType: rule.actionType,
    scope: rule.scope,
    window: rule.window,
    expiresAt: rule.expiresAt,
    maxActions: rule.maxActions,
    actionsUsed: rule.actionsUsed,
    ...guard,
  };
  const approval = await ctx.askOwner({
    type: "standing.rule.resume",
    payload: {
      ruleId: rule.id,
      workflowSha256: rule.workflowSha256,
      promptText: ["Resume this standing rule.", "", ...renderRuleText(text, now)].join("\n"),
    },
  });
  if (!approval.approved) throw refusalOf(approval);
  if (!resumeRule(ctx.db, rule.id)) {
    throw codedRefusal("ERR_STANDING_NOT_PAUSED", "the rule is not paused");
  }
  return viewOf(ctx.db, requireRule(ctx.db, rule.id), now);
}

function dismissOne(ctx: StandingRpcCtx, params: unknown): Record<string, unknown> {
  const s = requireSuggestion(ctx.db, suggestionIdOf(recordOrEmpty(params)["id"]));
  const changed = dismissSuggestion(ctx.db, s.id, (ctx.now ?? Date.now)());
  if (changed) {
    ctx.recordNarrowing("standing.suggestion.dismiss", JSON.stringify({ suggestionId: s.id }));
  }
  return { id: s.id, changed };
}

function narrow(
  ctx: StandingRpcCtx,
  params: unknown,
  verb: "pause" | "revoke",
): Record<string, unknown> {
  const rule = requireRule(ctx.db, idOf(params));
  const now = (ctx.now ?? Date.now)();
  const changed =
    verb === "pause" ? pauseRule(ctx.db, rule.id, now) : revokeRule(ctx.db, rule.id, now);
  if (changed) {
    ctx.recordNarrowing(`standing.rule.${verb}`, JSON.stringify({ ruleId: rule.id }));
  }
  return { ...viewOf(ctx.db, requireRule(ctx.db, rule.id), now), changed };
}

export async function dispatchStandingRpc(
  method: string,
  params: unknown,
  ctx: StandingRpcCtx,
): Promise<RpcMissOrHit> {
  return dispatchByMethod<StandingRpcCtx, unknown>(method, params, ctx, {
    "standing.list": (_p, c) => {
      const now = (c.now ?? Date.now)();
      return { rules: listRules(c.db).map((r) => viewOf(c.db, r, now)) };
    },
    "standing.suggestions": (_p, c) => ({
      suggestions: listSuggestions(c.db, "open").flatMap((s) => suggestionView(c.db, s) ?? []),
    }),
    "standing.dismissSuggestion": (p, c) => dismissOne(c, p),
    "standing.show": (p, c) => ({
      rule: viewOf(c.db, requireRule(c.db, idOf(p)), (c.now ?? Date.now)()),
    }),
    "standing.fires": (p, c) => firesOf(c, p),
    "standing.create": async (p, c) => ({ rule: await createRule(c, p) }),
    "standing.resume": async (p, c) => ({ rule: await resumeOne(c, p) }),
    "standing.pause": (p, c) => ({ rule: narrow(c, p, "pause") }),
    "standing.revoke": (p, c) => ({ rule: narrow(c, p, "revoke") }),
  });
}

/**
 * The owner's approval of one standing-rule action: the shared owner-only ask (`engine/owner-only-approval.ts`,
 * a gate-only executor with no delegation, a human answer only), kept under its old name.
 */
export { createOwnerOnlyAsk as createStandingOwnerAsk } from "../engine/owner-only-approval.ts";
