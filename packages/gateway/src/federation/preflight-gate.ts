import type { Database } from "bun:sqlite";
import type { PreflightCommandConfig } from "../config/nimbus-toml.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import type { ApprovalVerdict } from "../util/owner-prompt-timeout.ts";
import type { QuestionEnd } from "../util/question-end.ts";
import type { PreflightApprovalInput } from "./preflight-consent-broker.ts";
import {
  type PreflightRunParams,
  type PreflightRunResult,
  preflightFolder,
  runPreflightCommand,
} from "./preflight-runner.ts";
import { questionWindowMs, WAY_BACK_MS } from "./question-window.ts";
import { shownWords } from "./shown-text.ts";

// The owner is shown the ref and the first symbols as they are, so each has a length a line can hold.
const REF_RE = /^[A-Za-z0-9_./~^-]{1,300}$/;
const SURFACE_SYMBOL_RE = /^[A-Za-z0-9_.:#/-]{1,300}$/;
const MAX_SURFACE = 200;
const SHOWN_SURFACE = 10;

export type PreflightDecision =
  "answered" | "no_grant" | "not_configured" | "denied" | "no_answer" | "invalid";

export interface PreflightGateCtx {
  /** True iff the peer holds an active grant on the namespace (NamespaceStore.getActiveGrant). */
  readonly isPeerGranted: (namespace: string, peerId: string) => boolean;
  /** Resolve the LOCAL config command for the namespace; undefined → not configured (fail-closed). */
  readonly resolveCommand: (namespace: string) => PreflightCommandConfig | undefined;
  /** Local owner HITL approval (PreflightConsentBroker.requestVerdict), asked until `end`. */
  readonly requestApproval: (
    input: PreflightApprovalInput,
    end: QuestionEnd,
  ) => Promise<ApprovalVerdict>;
  /** How long the owner has to answer; less when the asker does not wait that long. */
  readonly approvalWindowMs: number;
  /** Run the configured command in the sandbox (preflight-runner.runPreflightCommand). */
  readonly runCommand: (
    cfg: PreflightCommandConfig,
    params: PreflightRunParams,
  ) => Promise<PreflightRunResult>;
  /** Audit each outcome (durationMs present on a real run). */
  readonly audit: (entry: {
    decision: PreflightDecision;
    peerId: string;
    namespace: string;
    durationMs?: number;
  }) => void;
  /** I18: when identity is enabled, the operator must be valid to serve. */
  readonly identity?: { readonly enabled: boolean; readonly isOperatorValid: () => boolean };
}

/**
 * The inbound request. A caller-supplied `command`/`cmd`/`args` field is intentionally NOT modeled
 * here — it is ignored. The command that runs is resolved ONLY from local config (I24).
 */
export interface InboundPreflight {
  readonly peerId: string;
  readonly namespace: string;
  readonly ref: string;
  readonly changedSurface: readonly string[];
  readonly purpose: string;
  /** How long the asker says it waits, untrusted (`questionWindowMs`). */
  readonly waitMs?: unknown;
  /** Fires when the asker hangs up: the question ends, and a yes no longer runs anything. */
  readonly gone?: AbortSignal | undefined;
}

export type PreflightResult =
  | { readonly kind: "ok"; readonly passed: boolean; readonly summary: string }
  | {
      readonly kind: "error";
      readonly error: "no_grant" | "not_configured" | "denied" | "no_answer";
    };

function validRequest(q: InboundPreflight): boolean {
  if (!REF_RE.test(q.ref)) return false;
  if (q.changedSurface.length > MAX_SURFACE) return false;
  return q.changedSurface.every((s) => SURFACE_SYMBOL_RE.test(s));
}

const ESCAPED_QUOTE = String.raw`\"`;

/** The command as one line to read: a part gets quotes when its borders would not show without them. */
function commandLine(cfg: PreflightCommandConfig): string {
  const readable = (part: string) =>
    /^[^\s"]+$/.test(part) ? part : `"${part.replaceAll('"', ESCAPED_QUOTE)}"`;
  return [cfg.command, ...cfg.args].map(readable).join(" ");
}

/** The question the owner answers: what the colleague sent, and what a yes runs on this computer. */
function questionFor(q: InboundPreflight, cfg: PreflightCommandConfig): PreflightApprovalInput {
  return {
    peerId: q.peerId,
    namespace: q.namespace,
    ref: q.ref,
    changedSurface: q.changedSurface.slice(0, SHOWN_SURFACE),
    changedCount: q.changedSurface.length,
    purpose: shownWords(q.purpose),
    command: commandLine(cfg),
    cwd: preflightFolder(cfg),
  };
}

/**
 * I24 — the SOLE path from an inbound federation.preflight to a sandbox spawn.
 * identity → validate → grant → resolve-LOCAL-command → LOCAL HITL approval → sandbox-run.
 * The caller never selects or supplies the command; missing config fails closed; no path/body leaks.
 */
export async function answerFederatedPreflight(
  ctx: PreflightGateCtx,
  q: InboundPreflight,
): Promise<PreflightResult> {
  if (ctx.identity?.enabled === true && !ctx.identity.isOperatorValid()) {
    ctx.audit({ decision: "no_grant", peerId: q.peerId, namespace: q.namespace });
    return { kind: "error", error: "no_grant" };
  }
  if (!validRequest(q)) {
    ctx.audit({ decision: "invalid", peerId: q.peerId, namespace: q.namespace });
    return { kind: "error", error: "no_grant" }; // opaque
  }
  if (!ctx.isPeerGranted(q.namespace, q.peerId)) {
    ctx.audit({ decision: "no_grant", peerId: q.peerId, namespace: q.namespace });
    return { kind: "error", error: "no_grant" };
  }
  const cfg = ctx.resolveCommand(q.namespace);
  if (cfg === undefined) {
    ctx.audit({ decision: "not_configured", peerId: q.peerId, namespace: q.namespace });
    return { kind: "error", error: "not_configured" };
  }
  const workMs = cfg.timeoutSeconds * 1000 + WAY_BACK_MS;
  const verdict = await ctx.requestApproval(questionFor(q, cfg), {
    ms: questionWindowMs(ctx.approvalWindowMs, q.waitMs, workMs),
    gone: q.gone,
  });
  // A yes counts only while the asker is there: nothing runs for nobody.
  const outcome = verdict === "approved" && q.gone?.aborted === true ? "no_answer" : verdict;
  if (outcome !== "approved") {
    ctx.audit({ decision: outcome, peerId: q.peerId, namespace: q.namespace });
    return { kind: "error", error: outcome };
  }
  const result = await ctx.runCommand(cfg, { ref: q.ref, changedSurface: q.changedSurface });
  ctx.audit({
    decision: "answered",
    peerId: q.peerId,
    namespace: q.namespace,
    durationMs: result.durationMs,
  });
  return { kind: "ok", passed: result.passed, summary: result.summary };
}

/**
 * The production `runCommand` thunk. Lives here (an allowed D18 site) so the sole `runPreflightCommand`
 * call sites stay confined to preflight-gate.ts + preflight-runner.ts (I24 static complement).
 */
export const defaultRunCommand: PreflightGateCtx["runCommand"] = (cfg, params) =>
  runPreflightCommand(cfg, params);

/**
 * The production `audit` thunk: appends a leak-proof `federation.preflight.<decision>` row to the
 * tamper-evident audit log (peerId + namespace + run duration only — never the ref, command, or
 * any output). Wired into the gate ctx by the dispatcher / LAN server.
 */
export function appendPreflightAudit(
  db: Database,
  entry: { decision: PreflightDecision; peerId: string; namespace: string; durationMs?: number },
): void {
  // audit_log.hitl_status is CHECK-constrained to approved|rejected|not_required. `answered` ran
  // after a local approval; `denied` was owner-rejected, and `no_answer` is a prompt nobody answered
  // (its own action type keeps the two apart); the fail-closed pre-HITL decisions (no_grant /
  // not_configured / invalid) never reached the gate → not_required.
  let hitlStatus: "approved" | "rejected" | "not_required" = "not_required";
  if (entry.decision === "answered") hitlStatus = "approved";
  else if (entry.decision === "denied" || entry.decision === "no_answer") hitlStatus = "rejected";
  appendAuditEntry(db, {
    actionType: `federation.preflight.${entry.decision}`,
    hitlStatus,
    actionJson: JSON.stringify({
      peerId: entry.peerId,
      namespace: entry.namespace,
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
    }),
    timestamp: Date.now(),
  });
}
