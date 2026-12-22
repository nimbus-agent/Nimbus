import { randomBytes } from "node:crypto";
import {
  DRY_RUN_LABEL,
  dryRunKindOf,
  predictOutcome,
} from "../connectors/connector-writes/dry-run-predict.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { REMEDIATION_CATALOG } from "../connectors/connector-writes/remediation-catalog.ts";
import {
  callIsReversible,
  reversibilityClassOf,
  reversibleIfOf,
  undoFreshRefusal,
  undoNeedsFreshRead,
  undoRefusalReason,
} from "../connectors/connector-writes/reversibility.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import type { CaptureVet } from "../engine/before-state-vet.ts";
import type { BeforeOnlyOutcome } from "../engine/executor.ts";
import { ENGINE_PROPOSAL_ID_RE } from "../engine/incident-link.ts";
import { serviceOf } from "../engine/service-of.ts";
import type { EngineProposalBlast, PlannedAction } from "../engine/types.ts";
import { failText } from "./failure-text.ts";
import { mintIncidentLink } from "./incident-link-mint.ts";
import type { IncidentRecordV1 } from "./incident-record-types.ts";
import { blastForPrompt } from "./proposal-blast.ts";
import {
  claimProposal,
  claimUndo,
  finishUndo,
  getProposal,
  isAdvisory,
  type ProposalDraft,
  type ProposalRow,
  setAdvisory,
  supersedeProposal,
  syncProposals,
} from "./proposal-store.ts";
import {
  type DeriveInput,
  deriveProposals,
  type ProposalEvidence,
  proposalIdFor,
} from "./proposals.ts";
import type { RemediateOutcome, TopProposal, UndoOutcome } from "./proposals-preview.ts";
import { createProposalListing, requireRecord } from "./remediation/listing.ts";
import {
  notReversibleText,
  parseEvidence,
  recordRun,
  recordRunFailure,
  requireStoredAction,
  settleUndo,
  undoRefusal,
} from "./remediation/outcomes.ts";
import type { DryRunOutcome, ProposalView, RemediationDeps } from "./remediation/types.ts";
import {
  assertDryRunnable,
  claimRefusal,
  proposalStillOffered,
  RemediationError,
} from "./remediation-guards.ts";

/**
 * The incident engine's remediation (Phase 10 IC5a, spec § 5.5, invariant I57 (b), static D46(c)). THE ONLY
 * module that builds an action from a remediation proposal, and so the only one that sets `engineProposal`.
 *
 * What it does: derives the proposals for a record (`proposals.ts`, pure), stores them (`proposal-store.ts`),
 * and on the owner's `remediate` / `undo` runs ONE stored proposal through the local owner's `execute()`: the
 * row's before-state read, the typed preview with `Proposed by: the incident engine` and the reversibility
 * label, the owner's approval (a typed confirmation for a Wave 4 row), the audit row and the egress row, all
 * carrying the incident link. It is never delegated (I20), never matched by a standing rule (I55), never
 * offered to the model (I53) and refused in advisory mode before ANYTHING else happens.
 *
 * The caller's only input is a record reference and a proposal (or action) id: the tool, its input and its
 * reversibility come from the stored row and the row table, never from the caller. This module lives outside
 * the D46(a) inert scope because it imports the row table; it makes no network call itself and the executor it
 * is handed is built by `engine/run-ask.ts` `buildRemediationExecutor`.
 */

export { blastForPrompt } from "./proposal-blast.ts";
/** The advisory switch, exported for IC6's runbook action steps (refused while on). */
export { isAdvisory } from "./proposal-store.ts";
export type {
  DerivedProposalView,
  RemediateOutcome,
  TopProposal,
  UndoOutcome,
} from "./proposals-preview.ts";
export type {
  DryRunOutcome,
  ExecutorLike,
  MakeExecutor,
  ProposalsPreviewResult,
  ProposalsResult,
  ProposalView,
  RemediationDeps,
} from "./remediation/types.ts";
export { RemediationError } from "./remediation-guards.ts";

export function createRemediation(deps: RemediationDeps) {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const rows = deps.rows ?? CONNECTOR_WRITE_ROWS;
  const mintActionId = deps.newActionId ?? (() => `act_${randomBytes(8).toString("hex")}`);
  const rowOf = (toolId: string): ConnectorWriteRow | undefined =>
    rows.find((r) => r.toolId === toolId);
  // Proposals this process is running or undoing now: never swept as a crashed run, however long the prompt waits.
  const inFlight = new Set<string>();

  function requireReady(): void {
    if (deps.ready !== undefined && !deps.ready()) {
      throw new RemediationError(
        "ERR_REMEDIATION_UNAVAILABLE",
        "this gateway cannot run a remediation (a demo gateway, or one still starting)",
      );
    }
  }

  function deriveFor(rec: { recordId: string; record: IncidentRecordV1 }) {
    const input: DeriveInput = {
      recordId: rec.recordId,
      record: rec.record,
      bindings: deps.bindingsFor(rec.record.binding.service),
      dependsOn: deps.dependsOn(),
      nowMs: now(),
      catalog: REMEDIATION_CATALOG,
      reversibilityOf: (toolId) => reversibilityClassOf(rowOf(toolId)),
    };
    return deriveProposals(db, input);
  }

  function view(p: ProposalRow): ProposalView {
    const row = rowOf(p.tool_id);
    const decl = row?.reversibility;
    const evidence = parseEvidence(p.evidence_json) as ProposalEvidence | null;
    return {
      id: p.id,
      kind: p.kind,
      toolId: p.tool_id,
      input: JSON.parse(p.input_json) as unknown,
      evidence,
      confidence: p.confidence,
      reversibility: p.reversibility,
      ...reversibleIfOf(p.tool_id),
      irreversibleReason: decl?.class === "irreversible" ? decl.reason : null,
      status: p.status,
      createdAtMs: p.created_at_ms,
      expiresAtMs: p.expires_at_ms,
      actionId: p.action_id,
      undoStatus: p.undo_status,
      undoable:
        p.status === "executed" &&
        p.undo_status === null &&
        p.captured_json !== null &&
        callIsReversible(row, JSON.parse(p.input_json), JSON.parse(p.captured_json)),
      dryRun: dryRunKindOf(p.tool_id, row?.before !== undefined),
    };
  }

  const listing = createProposalListing({ db, now, deriveFor, view, inFlight });

  /**
   * The proposal a push carries (IC5b, approve-from-push): derive and store WITHOUT reviving (a push is not the
   * owner's explicit listing, so a proposal the owner denied or let expire stays so), then the OPEN proposal with
   * the highest confidence (no confidence ranks lowest; a tie keeps list order), or null. Builds no action and
   * runs nothing: the push stores the id, and only `remediate` can act on it.
   */
  function topProposal(ref: string): TopProposal | null {
    const listed = listing.listAndStore(ref, false);
    let best: ProposalView | undefined;
    for (const p of listed.proposals) {
      if (p.status !== "proposed") continue;
      if (best === undefined || (p.confidence ?? -1) > (best.confidence ?? -1)) best = p;
    }
    if (best === undefined) return null;
    return {
      recordId: listed.recordId,
      id: best.id,
      kind: best.kind,
      toolId: best.toolId,
      reversibility: best.reversibility,
      ...(best.reversibleIf === undefined ? {} : { reversibleIf: best.reversibleIf }),
      confidence: best.confidence,
      expiresAtMs: best.expiresAtMs,
    };
  }

  /** The single place an engine-proposed action is built (static D46(c)): from the STORED row and the table. */
  function buildRemediationAction(
    recordId: string,
    proposalId: string,
    row: ConnectorWriteRow,
    input: unknown,
    blast: EngineProposalBlast | undefined,
  ): PlannedAction {
    const reversibility = reversibilityClassOf(row);
    return {
      type: row.actionType,
      payload: { mcpToolId: mcpClientToolKey(serviceOf(row.actionType), row.toolId), input },
      incident: mintIncidentLink(db, recordId),
      engineProposal: { proposalId, reversibility, ...(blast === undefined ? {} : { blast }) },
    };
  }

  /** The advisory switch refuses first: no lookup, no derivation, no claim, no executor (I57 (b)). */
  function refuseIfAdvisory(message: string): void {
    if (isAdvisory(db)) throw new RemediationError("ERR_ADVISORY_MODE", message);
  }

  /** Steps 4-5 of `remediate`: the claimed proposal runs through the owner's executor, once. */
  async function runClaimed(c: {
    readonly rec: { readonly recordId: string };
    readonly stored: ProposalRow;
    readonly draft: ProposalDraft;
    readonly actionId: string;
    readonly clientId: string;
  }): Promise<RemediateOutcome> {
    const { rec, stored, draft, actionId } = c;
    const p = { clientId: c.clientId };
    // 4. From the stored row, never from the caller: the tool, its input and its label.
    let captured: Readonly<Record<string, string>> | undefined;
    let nonHuman = false;
    inFlight.add(stored.id);
    try {
      const row = rowOf(stored.tool_id);
      if (row === undefined) throw new Error("the write row for this proposal no longer exists");
      // The blast radius from the derivation that just proved the proposal offered (depends_on may have changed).
      const action = buildRemediationAction(
        rec.recordId,
        stored.id,
        row,
        JSON.parse(stored.input_json) as unknown,
        blastForPrompt(draft.evidence, false),
      );
      const executor = deps.makeExecutor({
        clientId: p.clientId,
        onCaptured: (a, c) => {
          if (a.engineProposal?.proposalId === stored.id) captured = c;
        },
        onNonHuman: () => {
          nonHuman = true;
        },
      });
      const result = await executor.execute(action);
      return recordRun(db, {
        stored,
        actionId,
        isReversible: () => callIsReversible(row, JSON.parse(stored.input_json), captured),
        result,
        captured,
        nonHuman,
        nowMs: now(),
      });
    } catch (err) {
      return recordRunFailure(db, { stored, actionId, err, nonHuman, nowMs: now() });
    } finally {
      inFlight.delete(stored.id);
    }
  }

  async function remediate(p: {
    readonly ref: string;
    readonly proposalId: string;
    readonly clientId: string;
  }): Promise<RemediateOutcome> {
    // 1. Advisory mode refuses BEFORE anything: no record read, no derivation, no claim, no executor.
    refuseIfAdvisory(
      "advisory mode is on: proposals are shown, nothing is run (nimbus incident advisory off)",
    );
    requireReady();
    if (!ENGINE_PROPOSAL_ID_RE.test(p.proposalId)) {
      throw new RemediationError("ERR_PROPOSAL_NOT_FOUND", "that is not a proposal id");
    }
    const rec = requireRecord(db, p.ref);
    const stored0 = getProposal(db, p.proposalId);
    if (stored0?.record_id !== rec.recordId) {
      throw new RemediationError(
        "ERR_PROPOSAL_NOT_FOUND",
        "no proposal of this incident has that id",
      );
    }
    // 2. Re-derive WITHOUT reviving: the proposal must still be offered, identical, for the record as it is now.
    const derived = deriveFor(rec);
    syncProposals(db, {
      recordId: rec.recordId,
      version: rec.version,
      drafts: derived.drafts,
      nowMs: now(),
      revive: false,
      live: [...inFlight],
    });
    const draft = derived.drafts.find((d) => d.id === p.proposalId);
    const stored = getProposal(db, p.proposalId);
    if (draft === undefined || stored === null || !proposalStillOffered(stored, draft)) {
      if (stored?.status === "proposed") supersedeProposal(db, p.proposalId, now());
      throw new RemediationError(
        "ERR_PROPOSAL_STALE",
        "the incident record has changed and no longer offers this proposal; list the proposals again",
      );
    }
    // 3. The claim: one conditional UPDATE. Two concurrent remediations of one proposal: exactly one runs.
    const actionId = mintActionId();
    const claim = claimProposal(db, p.proposalId, actionId, now());
    if (!claim.ok) throw claimRefusal(claim.reason);
    return runClaimed({
      rec,
      stored,
      draft,
      actionId,
      clientId: p.clientId,
    });
  }

  /**
   * Phase 17 dry run: the proposal's row's before-state reads through the remediation executor, and the outcome
   * predicted from them. Refused in advisory mode like `remediate` (I57 (b)): a dry run still reads the target with
   * the owner's credentials. It claims nothing and writes nothing to the proposal store; the action is built in the
   * one place (`buildRemediationAction`, static D46(c)). The reply carries the reader's display fields only, never
   * the captured machine values.
   */
  async function dryRun(p: {
    readonly ref: string;
    readonly proposalId: string;
    readonly clientId: string;
  }): Promise<DryRunOutcome> {
    refuseIfAdvisory("advisory mode is on: nothing is read or run (nimbus incident advisory off)");
    requireReady();
    if (!ENGINE_PROPOSAL_ID_RE.test(p.proposalId)) {
      throw new RemediationError("ERR_PROPOSAL_NOT_FOUND", "that is not a proposal id");
    }
    const rec = requireRecord(db, p.ref);
    const stored = getProposal(db, p.proposalId);
    if (stored?.record_id !== rec.recordId) {
      throw new RemediationError(
        "ERR_PROPOSAL_NOT_FOUND",
        "no proposal of this incident has that id",
      );
    }
    assertDryRunnable(stored, inFlight.has(stored.id), now());
    // Derive only (no store write): the proposal must still be offered, identical, for the record as it is now.
    const draft = deriveFor(rec).drafts.find((d) => d.id === stored.id);
    if (draft === undefined || !proposalStillOffered(stored, draft)) {
      throw new RemediationError(
        "ERR_PROPOSAL_STALE",
        "the incident record has changed and no longer offers this proposal; list the proposals again",
      );
    }
    const row = rowOf(stored.tool_id);
    if (row === undefined) {
      throw new RemediationError(
        "ERR_PROPOSAL_STALE",
        "the write row for this proposal no longer exists",
      );
    }
    const input = JSON.parse(stored.input_json) as unknown;
    let captured: Readonly<Record<string, string>> | undefined;
    const executor = deps.makeExecutor({
      clientId: p.clientId,
      onCaptured: (a, c) => {
        if (a.engineProposal?.proposalId === stored.id) captured = c;
      },
      onNonHuman: () => {},
      dryRun: true,
    });
    const before: BeforeOnlyOutcome =
      executor.readBeforeOnly === undefined
        ? { status: "no_reader" }
        : await executor.readBeforeOnly(
            // The same action a real run builds, blast radius included (display only; a dry run shows no prompt).
            buildRemediationAction(
              rec.recordId,
              stored.id,
              row,
              input,
              blastForPrompt(draft.evidence, false),
            ),
          );
    return {
      proposalId: stored.id,
      toolId: stored.tool_id,
      before,
      prediction: predictOutcome(
        stored.tool_id,
        input,
        before.status === "ok" ? captured : undefined,
      ),
      label: DRY_RUN_LABEL,
    };
  }

  /** The undo's preconditions and its inverse call, refused (`ERR_UNDO_REFUSED`) before anything is claimed. */
  function planUndo(stored: ProposalRow): {
    readonly inverseRow: ConnectorWriteRow;
    readonly inverseInput: Record<string, unknown>;
  } {
    if (stored.status !== "executed") {
      throw undoRefusal(`that action did not run (it is ${stored.status})`);
    }
    const row = rowOf(stored.tool_id);
    const decl = row?.reversibility;
    if (decl?.class !== "reversible") throw undoRefusal(notReversibleText(decl));
    if (stored.undo_status === "undone") throw undoRefusal("that action was already undone");
    if (stored.undo_status === "undoing") {
      throw new RemediationError("ERR_PROPOSAL_BUSY", "an undo of that action is already running");
    }
    if (stored.captured_json === null) {
      throw undoRefusal("no before-state was recorded for it, so the inverse cannot be built");
    }
    const inverseInput = decl.invert(
      JSON.parse(stored.input_json) as Record<string, unknown>,
      JSON.parse(stored.captured_json) as Record<string, string>,
    );
    const inverseRow = rowOf(decl.inverse);
    if (inverseInput === undefined || inverseRow === undefined) {
      throw undoRefusal(undoRefusalReason(stored.tool_id, stored.input_json, stored.captured_json));
    }
    return { inverseRow, inverseInput };
  }

  async function undo(p: {
    readonly actionId: string;
    readonly clientId: string;
  }): Promise<UndoOutcome> {
    // Advisory mode refuses first, before any lookup or claim.
    refuseIfAdvisory("advisory mode is on: nothing is run (nimbus incident advisory off)");
    requireReady();
    const stored = requireStoredAction(db, p.actionId);
    const { inverseRow, inverseInput } = planUndo(stored);
    if (!claimUndo(db, p.actionId, now())) {
      throw new RemediationError("ERR_PROPOSAL_BUSY", "an undo of that action is already running");
    }
    let nonHuman = false;
    let vetoed: string | undefined;
    const inverseId = proposalIdFor(stored.record_id, "undo", inverseRow.toolId, inverseInput);
    // A conditionally reversible row is judged again on the inverse's FRESH read: the condition may no longer hold.
    const vetCapture: CaptureVet = (a, c) => {
      if (a.engineProposal?.proposalId === inverseId)
        vetoed = undoFreshRefusal(inverseRow.toolId, inverseInput, c);
      return vetoed;
    };
    inFlight.add(stored.id);
    try {
      const action = buildRemediationAction(
        stored.record_id,
        inverseId,
        inverseRow,
        inverseInput,
        blastForPrompt(parseEvidence(stored.evidence_json), true),
      );
      const executor = deps.makeExecutor({
        clientId: p.clientId,
        onCaptured: () => {},
        onNonHuman: () => {
          nonHuman = true;
        },
        ...(undoNeedsFreshRead(inverseRow.toolId) ? { vetCapture } : {}),
      });
      const result = await executor.execute(action);
      if (vetoed !== undefined) {
        finishUndo(db, p.actionId, "retry", now());
        throw undoRefusal(vetoed);
      }
      return settleUndo(db, p.actionId, result, nonHuman, now());
    } catch (err) {
      if (err instanceof RemediationError) throw err;
      finishUndo(db, p.actionId, "retry", now());
      return { actionId: p.actionId, status: "failed", reason: failText(err), nonHuman };
    } finally {
      inFlight.delete(stored.id);
    }
  }

  return {
    proposals: listing.proposals,
    preview: listing.preview,
    topProposal,
    remediate,
    dryRun,
    undo,
    advisory: (): boolean => isAdvisory(db),
    setAdvisory: (on: boolean): boolean => {
      setAdvisory(db, on, now());
      return on;
    },
  };
}

export type Remediation = ReturnType<typeof createRemediation>;
