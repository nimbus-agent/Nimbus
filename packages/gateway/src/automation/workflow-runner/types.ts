/** What a workflow run is asked to do, what it reports, and what its steps share. Types only. */

import type { Database } from "bun:sqlite";
import type { Agent } from "@mastra/core/agent";
import type { RunConversationalAgentParams } from "../../engine/run-conversational-agent.ts";
import type { WorkflowTrigger } from "../../engine/types.ts";
import type { LearningConfig } from "../../standing/approval-learning.ts";
import type { DeclaredQueryResult } from "../declared-query.ts";
import type { WorkflowStepResult } from "../workflow-dry-run.ts";
import type { QueryCount } from "../workflow-guard.ts";
import type { ReportOutputs } from "../workflow-report-run.ts";
import type { DeclaredQuery } from "../workflow-steps.ts";
import type { WorkflowWriteExecutor } from "../workflow-write-step.ts";

/** A run whose report step found no cost data for its period: it ended `skipped` and posted nothing. */
export type SkippedRunInfo = {
  readonly runId: string;
  readonly workflowName: string;
  readonly reason: string;
};

/** A run that stopped at a write step no standing rule covered and now waits for the owner (SA4). */
export type BlockedRunInfo = {
  readonly runId: string;
  readonly workflowName: string;
  readonly stepIndex: number;
  readonly stepLabel: string;
};

/**
 * Resumes a blocked run (SA4, `workflow.resume`): earlier write and run steps are skipped, earlier
 * QUERY steps are re-run against the current index (a query's rows are not persisted), and the run
 * continues from the blocked step. `expectedSha256` is the hash the blocked run executed; the runner
 * refuses if the stored workflow no longer hashes to it.
 */
export type WorkflowResume = {
  readonly runId: string;
  readonly blockedStep: number;
  readonly expectedSha256: string;
};

export type RunWorkflowExecutionParams = {
  db: Database;
  /** Needed only by a `run` step; a workflow of query and write steps runs with none. */
  agent?: Agent;
  /** Runs a `write` step's actions (SA2); built only by `buildWorkflowWriteExecutor`. */
  writeExecutor?: WorkflowWriteExecutor;
  /**
   * How the run started, derived by the IPC dispatcher from the client's declared kind. Absent
   * means the write actions carry no provenance. Never read from `workflow.run` params.
   */
  trigger?: WorkflowTrigger;
  workflowName: string;
  triggeredBy: string;
  dryRun: boolean;
  stream: boolean;
  sendChunk: (text: string) => void;
  conversationalRunner?: (p: RunConversationalAgentParams) => Promise<{ reply: string }>;
  readonly paramsOverride?: Readonly<Record<string, Record<string, unknown>>>;
  /**
   * Cancels the run at the NEXT STEP BOUNDARY. The in-flight step always runs
   * to completion — the signal is deliberately not threaded into step
   * execution or the LLM calls inside it.
   */
  readonly signal?: AbortSignal;
  /** Called once when the run blocks on a write no standing rule covered (the scheduler notifies). */
  readonly onBlocked?: (info: BlockedRunInfo) => void;
  /** Called once when a report step finds no cost data for its period and the run ends `skipped`. */
  readonly onSkipped?: (info: SkippedRunInfo) => void;
  /** The config directory a `report` step reads `[cost]` from; absent means report steps cannot run. */
  readonly costConfigDir?: string;
  /** Test seam: the clock a `report` step computes its period from (production: `Date.now`). */
  readonly now?: () => number;
  /** Set only by `workflow.resume`. */
  readonly resume?: WorkflowResume;
  /**
   * Approval learning (Phase 10 SA5): after an owner-started run finishes a write step, the pass
   * reads that run's audit rows and may record a standing-rule suggestion. Built by the gateway
   * from the live policy, the config and the demo flag; absent means off, so no caller learns
   * anything unless it says so. A throw is caught: learning never fails or changes a run.
   */
  readonly learning?: LearningConfig;
  /** Test seam: runs a declared query (production: `runDeclaredQuery`). Used by steps and the dry run. */
  readonly queryRunner?: (db: Database, q: DeclaredQuery) => DeclaredQueryResult;
};

export type RunWorkflowExecutionResult = {
  runId: string;
  /** The blocked run this one resumed (SA4). */
  resumedFrom?: string;
  /**
   * The run's terminal status: "preview" | "done" | "error" | "cancelled" | "blocked_on_approval" |
   * "condition_lapsed" (a resumed run whose blocked step's `when` no longer holds: it stopped there).
   * Mirrors what finalizeRun wrote to workflow_run — an IPC caller cannot read
   * that table, so a cancelled run would otherwise be indistinguishable from a
   * short one that completed.
   */
  status: string;
  dryRun: boolean;
  stepResults: WorkflowStepResult[];
};

export type StepExecOutcome =
  | { kind: "ok"; label: string; reply: string; status?: string }
  | { kind: "err"; label: string; message: string; halt: boolean }
  | { kind: "blocked"; label: string; message: string }
  | { kind: "skipped_run"; label: string; message: string }
  /** The step's `when` did not hold: nothing ran, nothing was asked, the run goes on. */
  | { kind: "not_taken"; label: string; message: string; guard: string };

/** What the steps of one run share: the outputs of `run` steps and the query results. */
export type RunState = {
  readonly outputs: string[];
  readonly queries: Map<string, QueryCount>;
  readonly reports: ReportOutputs;
  readonly workflowId: string;
  readonly workflowSha256: string;
  readonly workflowName: string;
  readonly startedAt: number;
};
