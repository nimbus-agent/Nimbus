/** The CLI's own declaration of the `engine.explainLast` reply shapes (a copy of the gateway's). */

/** Why a candidate did or did not reach the model. */
export type CandidateOutcome =
  | "shown"
  | "cut: probe slice"
  | "cut: over cap"
  | "cut: service fairness";

export type ContributingPass =
  | { readonly kind: "primary-hybrid" }
  | { readonly kind: "quoted"; readonly query: string }
  /** What an older gateway sends for `listed` with a repository. */
  | { readonly kind: "repo-slug"; readonly slug: string }
  | { readonly kind: "item-kind"; readonly type: string }
  | { readonly kind: "listed"; readonly slug?: string; readonly state?: string }
  | { readonly kind: "fallback-term"; readonly term: string };

export type LocalCandidate = {
  readonly sourceId: string;
  readonly service: string;
  readonly indexedType: string;
  readonly title: string;
  /** Absent for repo-slug rows: that projection does not select modified_at. */
  readonly modifiedAt?: number;
  /** Absent for repo-slug rows: no score was ever computed for them. */
  readonly score?: number;
  readonly matchScore?: number;
  readonly recencyComponent?: number;
  readonly servicePriorityComponent?: number;
  readonly scoringFormula?: "hybrid_rrf" | "fts_rank";
  readonly pass: ContributingPass;
  readonly outcome: CandidateOutcome;
};

export type SourceSummaryEntry = {
  readonly service: string;
  readonly type: string;
  readonly count: number;
};

export type CollectedToolCall = {
  readonly toolId: string;
  readonly service: string;
  readonly status: "ok" | "error";
  readonly durationMs: number;
  readonly paramsJson: string | null;
  /** Present only for `searchLocalIndex` calls, which rank internally. */
  readonly ranking?: {
    readonly totalMatches: number;
    readonly itemsInWindow: number;
    readonly sourceSummary: readonly SourceSummaryEntry[];
  };
};

export type ModelRoute = {
  readonly provider: string;
  readonly model: string;
  readonly isLocal: boolean;
  readonly fallbackFrom?: string;
};

export type ClassifierVerdict =
  | { readonly called: false; readonly reason: string }
  | {
      readonly called: true;
      readonly intent: string;
      readonly confidence: number;
      readonly entities: Readonly<Record<string, string>>;
      readonly destination: string;
    };

export type NamedSources = {
  readonly services: readonly string[];
  /** Nothing else was used; false: these were searched first. */
  readonly strict: boolean;
  /** Those that hold no items. */
  readonly missing: readonly string[];
};

export type FallbackInfo = { readonly error: string };

export type Truncation = {
  readonly shown: number;
  readonly total: number;
  readonly atLeast: boolean;
};

/**
 * What the primary search did. OPTIONAL on the wire: an older gateway sends none (renderer falls back).
 */
export type PrimaryRetrieval = {
  readonly vectorRanked: boolean;
  readonly notes: readonly string[];
};

export type LocalContextPayload = {
  readonly searchTerms: string;
  readonly primaryRetrieval?: PrimaryRetrieval;
  readonly fallbackTermFired?: string;
  readonly truncation: Truncation;
  readonly pool: readonly LocalCandidate[];
  readonly discardedTail: readonly { service: string; type: string; count: number }[];
};

export type ExplainRecordBase = {
  readonly askedAt: number;
  readonly durationMs: number;
  readonly question: string;
  readonly source: "chatops" | "local";
  readonly persona: string;
  /** Absent means "no model route was resolved" — never fabricated. */
  readonly modelRoute?: ModelRoute;
  readonly classifier: ClassifierVerdict;
  /** The sources the question named as its limit. OPTIONAL on the wire: an older gateway sends none. */
  readonly sources?: NamedSources;
  /** Present when the local router threw and the turn silently re-ran on the agent. */
  readonly fallbackFromLocalRouter?: FallbackInfo;
};

export type ExplainRecordView = ExplainRecordBase &
  (
    | { readonly route: "empty_index" }
    | ({ readonly route: "local_context" } & LocalContextPayload)
    | {
        readonly route: "agent_tools";
        readonly toolCalls: readonly CollectedToolCall[];
        /**
         * Present only when a local indexed-context probe was ALSO built for this turn (the
         * local-router fallback path). Absent means none was built, never that one was lost.
         */
        readonly localContextAlsoGiven?: LocalContextPayload;
      }
    | { readonly route: "plan_dispatch"; readonly plan: string }
    | {
        readonly route: "failed";
        readonly stage: "classification" | "retrieval" | "model" | "dispatch";
        readonly error: string;
        /** Present only for a "dispatch"-stage failure — the plan that was being dispatched. */
        readonly plan?: string;
      }
  );

export type ExplainLastResult =
  | { readonly record: null; readonly reason: "no_ask_since_start" }
  | { readonly record: ExplainRecordView };
