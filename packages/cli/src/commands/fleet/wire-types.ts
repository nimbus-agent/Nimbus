/** What the `fleet.*` calls answer with, and the client and sink the subcommands write through. */

/**
 * The slice of the IPC client this command uses. Narrow so a test can supply one.
 *
 * `call` returns `Promise<unknown>` rather than a generic `Promise<T>` — matching
 * `ExecClient`/`ComputerClient` — so a mock's inferred return type does not have to satisfy an
 * arbitrary caller-chosen `T`; each call site below casts to the shape it expects.
 */
export interface FleetIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}

interface FleetJobStateShape {
  readonly lastAttemptAt: number | null;
  readonly lastSuccessAt: number | null;
  readonly consecutiveFailures: number;
  readonly backoffUntil: number | null;
  readonly lastError: string | null;
}

export interface FleetLayerShape {
  readonly kind: string;
  readonly id: string;
  readonly path: string;
}

export interface FleetStatusResultShape {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly allowRemote: boolean;
  readonly remoteCallBudget: number;
  readonly minIdleSeconds: number;
  readonly requireAcPower: boolean;
  readonly retentionDays: number;
  readonly jobsConfigured: number;
  /** Optional: an older gateway omits it (and `droppedJobs`); both are read with `== null`. */
  readonly jobsDisabled?: number;
  readonly droppedJobs?: readonly {
    readonly name: string | null;
    readonly layer: FleetLayerShape;
    readonly reason: string;
  }[];
  readonly probe: {
    readonly power: string;
    readonly idleMs: number | null;
    readonly source: string;
  };
}

interface FleetJobSweepListEntryShape {
  readonly kind: string;
  readonly maxSubjects: number;
  readonly pathPrefix: string | null;
  readonly subjectsTotal: number | null;
  readonly cursor: string | null;
  readonly emptyReason: string | null;
  readonly rotationExceedsRetention: boolean | null;
}

export interface FleetJobListEntryShape {
  readonly name: string;
  readonly agent: string;
  readonly intervalSeconds: number;
  readonly state: FleetJobStateShape | null;
  /**
   * Optional, not just nullable: this is the shape of a response from the GATEWAY, which this CLI
   * releases separately from and can be OLDER than — a pre-sweep gateway's `fleet.list` never sends
   * this field at all, rather than sending it as `null`. The render path below reads it with `==
   * null`, on purpose, to tolerate that absence; keep the two in sync — narrowing this to
   * non-optional invites deleting that check as "redundant" when it is the version-skew guard.
   */
  readonly sweep?: FleetJobSweepListEntryShape | null;
  /** Optional for the same version-skew reason as `sweep`; read with `== null`. */
  readonly layer?: FleetLayerShape | null;
}

export interface FleetDisabledListEntryShape {
  readonly name: string;
  readonly agent: string | null;
  readonly layer: FleetLayerShape;
  readonly disables: readonly FleetLayerShape[];
}

export interface FleetBriefSummaryShape {
  readonly id: string;
  readonly runId: string;
  readonly jobId: string;
  /**
   * Optional for the same reason as `FleetJobListEntryShape.sweep`: an older gateway's
   * `fleet.briefs` response predates this field and omits it entirely. `runBriefs` reads it with
   * `== null` for that reason — do not tighten this to required without also removing that check.
   */
  readonly subjectKey?: string;
  readonly agentMethod: string;
  readonly briefMarkdown: string | null;
  readonly findingsJson: string;
  readonly synthesisJson: string | null;
  readonly createdAt: number;
}

export interface FleetRunSummaryShape {
  readonly runId: string | null;
  readonly outcome: "completed" | "yielded" | "deferred" | "failed";
  readonly jobsAttempted: number;
  readonly jobsCompleted: number;
  readonly jobsUnattempted: number;
  readonly jobsSkippedNotDue: number;
  /**
   * Optional for the same reason as `FleetJobListEntryShape.sweep`: a pre-sweep gateway's
   * `fleet.runNow` response predates these three counters and omits them entirely rather than
   * sending `0`. Neither this field nor its two siblings is read anywhere in this file today — if
   * one becomes read, read it with `== null` / `??`, on purpose, to tolerate that absence; keep
   * this comment in sync — narrowing these to non-optional invites deleting that tolerance as
   * "redundant" when it is the version-skew guard.
   */
  readonly subjectsInScope?: number;
  readonly subjectsAttempted?: number;
  readonly subjectsCompleted?: number;
}

export interface FleetDigestResultShape {
  readonly windowMs: number;
  readonly generatedAt: number;
  readonly markdown: string;
  readonly jobs: readonly unknown[];
  /**
   * Optional for the same reason as `FleetJobListEntryShape.sweep`: a pre-sweep gateway's
   * `fleet.digest` response predates this field and omits it entirely. Not read anywhere in this
   * file today (the digest is printed via `r.markdown` or re-serialized whole) — if that changes,
   * read it with `== null` / `??`, on purpose, to tolerate that absence.
   */
  readonly sweeps?: readonly unknown[];
  readonly notCompared: {
    readonly firstObservation: readonly unknown[];
    readonly notSummarizable: readonly unknown[];
    readonly noBriefInWindow: readonly unknown[];
    readonly agentChanged: readonly unknown[];
  };
}

/** Where rendered output goes. Injected so rendering is testable without a live process. */
export interface OutcomeSink {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}
