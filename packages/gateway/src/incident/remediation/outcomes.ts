/** Looking up an action that ran, and recording how a run or an undo ended. */
import type { Database } from "bun:sqlite";
import type { ActionResult } from "../../engine/types.ts";
import {
  finishProposal,
  finishUndo,
  getProposalByAction,
  type ProposalRow,
} from "../proposal-store.ts";
import type { RemediateOutcome, UndoOutcome } from "../proposals-preview.ts";
import { RemediationError } from "../remediation-guards.ts";

const ACTION_ID_RE = /^act_[0-9a-f]{16}$/;
const FAIL_TEXT_MAX = 200;

export function parseEvidence(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}

export function undoRefusal(message: string): RemediationError {
  return new RemediationError("ERR_UNDO_REFUSED", message);
}

export function notReversibleText(
  decl: { readonly class: string; readonly reason?: string } | undefined,
): string {
  return decl?.class === "irreversible"
    ? `irreversible: ${decl.reason}`
    : "unknown: Nimbus does not know whether this can be undone";
}

export function failText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // Control characters (C0 and DEL) become spaces, then the text is cut.
  const flat = Array.from(raw, (c) => (c < " " || c === "\u007f" ? " " : c)).join("");
  return flat.slice(0, FAIL_TEXT_MAX);
}

export function requireStoredAction(db: Database, actionId: string): ProposalRow {
  if (!ACTION_ID_RE.test(actionId)) {
    throw new RemediationError("ERR_PROPOSAL_NOT_FOUND", "that is not an action id");
  }
  const stored = getProposalByAction(db, actionId);
  if (stored === null) {
    throw new RemediationError("ERR_PROPOSAL_NOT_FOUND", "no action has that id");
  }
  return stored;
}

/** Records how a claimed proposal's run ended and whether it can be undone. */
export function recordRun(
  db: Database,
  run: {
    readonly stored: ProposalRow;
    readonly actionId: string;
    /** Asked only for a recorded success: the row table lives with the caller. */
    readonly isReversible: () => boolean;
    readonly result: ActionResult;
    readonly captured: Readonly<Record<string, string>> | undefined;
    readonly nonHuman: boolean;
    readonly nowMs: number;
  },
): RemediateOutcome {
  const { stored, actionId, result, captured, nonHuman, nowMs } = run;
  if (result.status === "ok") {
    const recorded = finishProposal(db, stored.id, "executed", nowMs, captured);
    if (!recorded) {
      // Dispatched, so reported as executed (never failed: that invites a rerun), but unrecorded: no undo here.
      return {
        proposalId: stored.id,
        actionId,
        status: "executed",
        reason:
          "the action ran, but its proposal record had changed meanwhile, so it was not recorded and cannot be undone with nimbus incident undo",
        nonHuman,
        undoable: false,
      };
    }
    return {
      proposalId: stored.id,
      actionId,
      status: "executed",
      nonHuman,
      undoable: run.isReversible(),
    };
  }
  finishProposal(db, stored.id, "denied", nowMs);
  return {
    proposalId: stored.id,
    actionId,
    status: "denied",
    reason: failText(result.reason),
    nonHuman,
    undoable: false,
  };
}

export function recordRunFailure(
  db: Database,
  run: {
    readonly stored: ProposalRow;
    readonly actionId: string;
    readonly err: unknown;
    readonly nonHuman: boolean;
    readonly nowMs: number;
  },
): RemediateOutcome {
  const { stored, actionId, err, nonHuman, nowMs } = run;
  finishProposal(db, stored.id, "failed", nowMs);
  return {
    proposalId: stored.id,
    actionId,
    status: "failed",
    reason: failText(err),
    nonHuman,
    undoable: false,
  };
}

/** Records how the inverse ran: an approved success is `undone`, a refusal leaves it retryable. */
export function settleUndo(
  db: Database,
  actionId: string,
  result: ActionResult,
  nonHuman: boolean,
  nowMs: number,
): UndoOutcome {
  if (result.status === "ok") {
    finishUndo(db, actionId, "undone", nowMs);
    return { actionId, status: "undone", nonHuman };
  }
  finishUndo(db, actionId, "retry", nowMs);
  return { actionId, status: "denied", reason: failText(result.reason), nonHuman };
}
