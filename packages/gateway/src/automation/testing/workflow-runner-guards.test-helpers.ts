import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import {
  buildUnattendedWorkflowWriteExecutor,
  buildWorkflowWriteExecutor,
} from "../../engine/run-ask.ts";
import type { ConnectorDispatcher, PlannedAction, WorkflowTrigger } from "../../engine/types.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ConsentCoordinator } from "../../ipc/consent.ts";
import type { runWorkflowExecution } from "../workflow-runner.ts";

export const DAY = 86_400_000;
export const QUERY = {
  kind: "query",
  label: "old-read-mail",
  query: {
    service: "gmail",
    type: "email",
    where: [{ metadata: "labelIds", notContains: "UNREAD" }, { olderThanDays: 60 }],
    select: "metadata.threadId",
    distinct: true,
    limit: 200,
  },
};
export const FROM = { threadId: { from: "old-read-mail", column: "metadata.threadId" } };

/** A query, a write guarded by `when`, and (optionally) more steps. */
export function guardedSteps(when: unknown, more: readonly unknown[] = []): unknown[] {
  return [
    QUERY,
    { kind: "write", label: "archive", when, tool: "gmail_thread_archive", input: FROM },
    ...more,
  ];
}
export const GT0 = { count: "old-read-mail", gt: 0 };

export const archives = (d: readonly PlannedAction[]) =>
  d.filter((a) => a.type === "gmail.thread.archive");

export type RunOpts = Omit<Partial<Parameters<typeof runWorkflowExecution>[0]>, "trigger"> & {
  trigger?: WorkflowTrigger | undefined;
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupWorkflowRunnerGuardsTests() {
  let db: Database;

  let localIndex: LocalIndex;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
  });

  afterEach(() => db.close());

  function seedThreads(ids: readonly string[]): void {
    for (const id of ids) {
      db.query(
        `INSERT INTO item (id, service, type, external_id, title, modified_at, metadata, synced_at)
       VALUES (?, 'gmail', 'email', ?, 't', ?, ?, ?)`,
      ).run(
        `gmail:${id}`,
        id,
        Date.now() - 90 * DAY,
        JSON.stringify({ threadId: id, labelIds: ["INBOX"] }),
        Date.now(),
      );
    }
  }

  const clearThreads = (): void => void db.run("DELETE FROM item WHERE service = 'gmail'");

  function harness() {
    const dispatched: PlannedAction[] = [];
    const asked: string[] = [];
    const egress: unknown[] = [];
    const dispatcher: ConnectorDispatcher = {
      async dispatch(action) {
        dispatched.push(action);
        if (action.type === "gmail.before.read") {
          return { messages: [{ id: "m", labelIds: ["INBOX"], payload: {} }] };
        }
        return { archived: true };
      },
    };
    const common = {
      localIndex,
      dispatcher,
      egressSink: { append: (r: unknown) => void egress.push(r) } as never,
      getTribalKbConfig: () => undefined,
      enforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>(), chatops: [] }) as never,
    };
    const coordinator: ConsentCoordinator = {
      requestConsent: async (_c, p) => {
        asked.push(p.prompt);
        return { approved: true, answerSource: "human" };
      },
      requestConfirmedConsent: async () => ({ approved: false, typed: "", answerSource: "human" }),
      rejectAllPending(): void {},
      pendingCount: () => 0,
    };
    return {
      dispatched,
      asked,
      egress,
      unattended: buildUnattendedWorkflowWriteExecutor(common),
      attended: buildWorkflowWriteExecutor({
        ...common,
        clientId: "owner-cli",
        consentCoordinator: coordinator,
      }),
    };
  }

  const stepRows = (runId: string) =>
    db
      .query(
        "SELECT step_index, label, status, result_json FROM workflow_run_step WHERE run_id = ? ORDER BY step_index",
      )
      .all(runId) as Array<{
      step_index: number;
      label: string;
      status: string;
      result_json: string;
    }>;

  const auditOf = (type: string) =>
    db
      .query("SELECT action_json, hitl_status FROM audit_log WHERE action_type = ?")
      .all(type) as Array<{
      action_json: string;
      hitl_status: string;
    }>;

  return {
    get db() {
      return db;
    },
    seedThreads,
    clearThreads,
    harness,
    stepRows,
    auditOf,
  };
}
