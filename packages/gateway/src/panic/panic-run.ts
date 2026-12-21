/**
 * The `nimbus panic` run (spec § Step order, § Audit, § Result shape): the steps in their fixed
 * order, each audited, a failure in one never stopping the next, then one summary row.
 *
 * Revoke first, then audit: a step's door is already closed when its `panic.<step>` row is
 * appended, so a failed append marks that step `failed` but undoes nothing. A failed summary append
 * still returns the whole result (`summaryAudited: false`): the owner is never blind during an
 * incident. Audit rows carry `{runId, step, outcome, count}` (the summary: run id, overall outcome,
 * failed step names); never an error text, a key name or a Vault value.
 *
 * Rows are written with `hitlStatus: "not_required"`: the owner's typed `panic` confirmation is a
 * CLI-side check, not an executor gate, and only the gate records an approval (I4).
 */
import type { Database } from "bun:sqlite";
import { appendAuditEntry } from "../db/audit-chain.ts";
import type { PanicInventory, RotationEntry } from "./panic-inventory.ts";
import { PANIC_STEP_ORDER, type PanicStepName, type StepResult } from "./panic-types.ts";

export { PANIC_STEP_ORDER };

/** Step 7's note when step 1 failed: the premise "nothing can use the old key" no longer holds. */
export const IDENTITY_STILL_LIVE_NOTE = "the old key is still live in memory: stop the gateway";

/**
 * What a step returns: its outcome, plus owner-facing text. `notes` and `restore` are plain text
 * for the owner (never a value); `shareOldFingerprint` is the old share public-key fingerprint.
 */
export type PanicStepOutput = StepResult & {
  notes?: readonly string[];
  restore?: readonly string[];
  shareOldFingerprint?: string;
};

export type PanicStep = {
  name: PanicStepName;
  run(prior: ReadonlyMap<PanicStepName, StepResult>): Promise<PanicStepOutput>;
};

export type PanicAuditRow = { actionType: string; actionJson: string; timestamp: number };

/** Where the run's rows go. Production: `panicAuditFor(db)`, the BLAKE3-chained `audit_log`. */
export interface PanicAudit {
  append(row: PanicAuditRow): void;
}

export function panicAuditFor(db: Database): PanicAudit {
  return {
    append: (row) => {
      appendAuditEntry(db, { ...row, hitlStatus: "not_required" });
    },
  };
}

export type PanicResult = {
  runId: string;
  steps: (StepResult & { step: PanicStepName })[];
  counts: Record<PanicStepName, number>;
  peers: PanicInventory["peers"];
  /**
   * THIS machine's identity fingerprint from the inventory taken BEFORE the first step: the old
   * key, the one its peers still trust, for `nimbus team revoke-peer` on the owner's other machines.
   */
  selfFingerprint: PanicInventory["selfFingerprint"];
  /**
   * True when any step failed (its own work or its audit row) or the summary row could not be
   * appended: the CLI exits non-zero.
   */
  anyFailed: boolean;
  summaryAudited: boolean;
  restore: string[];
  rotation: RotationEntry[];
  shareOldFingerprint?: string;
  notes: string[];
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function assertStepOrder(steps: readonly PanicStep[]): void {
  const names = steps.map((s) => s.name);
  const ok =
    names.length === PANIC_STEP_ORDER.length && names.every((n, i) => n === PANIC_STEP_ORDER[i]);
  if (!ok) {
    throw new Error(`panic steps must be exactly PANIC_STEP_ORDER, got [${names.join(", ")}]`);
  }
}

async function runOne(
  step: PanicStep,
  prior: ReadonlyMap<PanicStepName, StepResult>,
): Promise<PanicStepOutput> {
  try {
    return await step.run(prior);
  } catch (e) {
    return { outcome: "failed", count: 0, error: errText(e) };
  }
}

function stepResult(out: PanicStepOutput): StepResult {
  return out.error === undefined
    ? { outcome: out.outcome, count: out.count }
    : { outcome: out.outcome, count: out.count, error: out.error };
}

/** Restore lines the run itself owns: what is true whichever step did it. */
function runRestore(inventory: PanicInventory): string[] {
  const out: string[] = [];
  if (inventory.peers.length > 0) {
    out.push(
      "On each machine listed under peers, revoke this machine's grants and pairing: rotating the keys here does not change what they trust.",
    );
  }
  if (inventory.rotation.length > 0) {
    out.push("Rotate each credential in the rotation list at its provider.");
  }
  return out;
}

/**
 * Run `steps` (exactly `PANIC_STEP_ORDER`, else it throws before any step runs). `inventory` is the
 * one taken before the first step: it supplies the peers and the rotation list. `counts` are what
 * each step reports, which equal the inventory's counts for the same state.
 */
export async function runPanic(
  steps: PanicStep[],
  audit: PanicAudit,
  now: () => number,
  inventory: PanicInventory,
): Promise<PanicResult> {
  assertStepOrder(steps);
  const runId = crypto.randomUUID();
  const prior = new Map<PanicStepName, StepResult>();
  const results: (StepResult & { step: PanicStepName })[] = [];
  const notes: string[] = [];
  const restore: string[] = [];
  let shareOldFingerprint: string | undefined;

  for (const step of steps) {
    const out = await runOne(step, prior);
    // `prior` holds the step's own outcome: a later step asks whether the work was done, and an
    // audit failure does not reopen a closed door.
    prior.set(step.name, stepResult(out));
    notes.push(...(out.notes ?? []));
    restore.push(...(out.restore ?? []));
    if (out.shareOldFingerprint !== undefined) shareOldFingerprint = out.shareOldFingerprint;

    let reported = stepResult(out);
    try {
      audit.append({
        actionType: `panic.${step.name}`,
        actionJson: JSON.stringify({
          runId,
          step: step.name,
          outcome: reported.outcome,
          count: reported.count,
        }),
        timestamp: now(),
      });
    } catch (e) {
      const auditError = `audit append failed: ${errText(e)}`;
      reported = {
        outcome: "failed",
        count: reported.count,
        error: reported.error === undefined ? auditError : `${reported.error}; ${auditError}`,
      };
    }
    results.push({ step: step.name, ...reported });
  }

  const failed = results.filter((r) => r.outcome === "failed").map((r) => r.step);
  let summaryAudited = true;
  try {
    audit.append({
      actionType: "panic.run",
      actionJson: JSON.stringify({
        runId,
        outcome: failed.length > 0 ? "failed" : "done",
        failedSteps: failed,
      }),
      timestamp: now(),
    });
  } catch {
    summaryAudited = false;
  }

  const counts = Object.fromEntries(results.map((r) => [r.step, r.count])) as Record<
    PanicStepName,
    number
  >;
  const fp = shareOldFingerprint === undefined ? {} : { shareOldFingerprint };
  return {
    runId,
    steps: results,
    counts,
    peers: inventory.peers,
    selfFingerprint: inventory.selfFingerprint,
    anyFailed: failed.length > 0 || !summaryAudited,
    summaryAudited,
    restore: [...restore, ...runRestore(inventory)],
    rotation: inventory.rotation,
    notes,
    ...fp,
  };
}
