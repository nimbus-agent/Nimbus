import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, setSystemTime } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../../connectors/connector-writes/index.ts";
import { appendAuditEntry } from "../../db/audit-chain.ts";
import { appendBootMarker } from "../../egress/egress-boot-marker.ts";
import { THIS_BINARY_COVERAGE } from "../../egress/egress-coverage.ts";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { createBeforeStateRunner, isBeforeReadActionType } from "../../engine/before-state.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import type { MismatchCode, ProposerProof } from "../agent-door-proof.ts";
import { proveByProposer } from "../agent-door-proof.ts";

export const OK_CHAIN = { ok: true } as const;
export const T0 = 1_000_000;

export const idOf = (n: number): string => `cap_${n.toString(16).padStart(32, "0")}`;
export const WRITE = "slack.message.post";

export interface Opts {
  readonly label?: string | null;
  readonly connection?: string;
  readonly actionType?: string;
}
export const codesOf = (p: ProposerProof): MismatchCode[] =>
  p.completeness.mismatches.map((m) => m.code);

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupAgentDoorProofTests() {
  let db: Database;

  beforeEach(() => {
    db = openMigratedMemoryDb();
    setSystemTime(new Date(T0 - 10));
    appendBootMarker(db, THIS_BINARY_COVERAGE, T0 - 10);
  });

  afterEach(() => {
    setSystemTime();
    db.close();
  });

  /** The `capture.submit` row, shaped as `writeSubmittedCapture` writes it. */
  function submit(id: string, at: number, o: Opts = {}): void {
    appendAuditEntry(db, {
      actionType: "capture.submit",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({
        captureId: id,
        kind: "action",
        actionType: o.actionType ?? WRITE,
        basis: "approved",
        payloadBytes: 10,
        clientLabel: o.label === undefined ? "claude-desktop" : o.label,
        connection: o.connection ?? "conn-1",
        outcome: "proposed",
      }),
      timestamp: at,
      sessionId: o.connection ?? "conn-1",
    });
  }

  function accept(id: string, at: number, o: Opts & { readonly preVersion?: boolean } = {}): void {
    const label = o.label === undefined ? "claude-desktop" : o.label;
    appendAuditEntry(db, {
      actionType: "capture.action.accept",
      hitlStatus: "not_required",
      actionJson: JSON.stringify(
        o.preVersion === true
          ? { captureId: id, actionType: o.actionType ?? WRITE, basis: "approved" }
          : {
              captureId: id,
              actionType: o.actionType ?? WRITE,
              basis: "approved",
              door: "agent",
              clientLabel: label,
              labelSource: "declared",
              connection: o.connection ?? "conn-1",
            },
      ),
      timestamp: at,
      sessionId: "owner-cli",
    });
  }

  function outcome(id: string, at: number, state: "executed" | "rejected" | "failed"): void {
    appendAuditEntry(db, {
      actionType: "capture.action.outcome",
      hitlStatus: "not_required",
      actionJson: JSON.stringify({ captureId: id, actionType: WRITE, outcome: state }),
      timestamp: at,
      sessionId: "owner-cli",
    });
  }

  /** The real executor, writing the gate row and the ledger row of the agent's write (and its before-read). */
  async function dispatch(
    id: string,
    at: number,
    o: Opts & { readonly approve?: boolean; readonly withBefore?: boolean } = {},
  ): Promise<void> {
    setSystemTime(new Date(at));
    const exec = new ToolExecutor(
      {
        requestApproval: async () => ({
          approved: o.approve ?? true,
          answerSource: "human" as const,
        }),
      },
      { recordAudit: (e) => appendAuditEntry(db, e) },
      {
        dispatch: async (a) =>
          isBeforeReadActionType(a.type)
            ? {
                key: "NIM-1",
                fields: { summary: "s", status: { name: "Open" }, issuetype: { name: "Bug" } },
              }
            : { ok: true },
      },
      undefined,
      makeEgressSink(db),
      NO_POLICY_OVERLAY,
      () => "team",
      o.withBefore === true
        ? { beforeState: createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS }) }
        : {},
    );
    const jira = o.withBefore === true;
    const action: PlannedAction = {
      type: jira ? "jira.comment.add" : (o.actionType ?? WRITE),
      origin: "agent",
      proposer: {
        door: "agent",
        captureId: id,
        label: o.label === undefined ? "claude-desktop" : o.label,
        labelSource: "declared",
        summary: "s",
        createdAt: 0,
        expiresAt: 1,
      },
      payload: jira
        ? { mcpToolId: "jira_comment_add", input: { issueKey: "NIM-1", body: "hi" } }
        : { mcpToolId: "slack_message_post", input: { text: "hi" } },
    };
    await exec.execute(action);
  }

  /** One complete, correct history of an executed proposal. */
  async function executed(
    n: number,
    at: number,
    o: Opts & { withBefore?: boolean } = {},
  ): Promise<string> {
    const id = idOf(n);
    submit(id, at, o);
    accept(id, at + 10, o);
    await dispatch(id, at + 20, o);
    outcome(id, at + 30, "executed");
    return id;
  }

  function prove(extra: Partial<Parameters<typeof proveByProposer>[1]> = {}): ProposerProof {
    return proveByProposer(db, { audit: OK_CHAIN, egress: OK_CHAIN, ...extra });
  }

  return {
    get db() {
      return db;
    },
    submit,
    accept,
    outcome,
    dispatch,
    executed,
    prove,
  };
}
