// Type-only module: NO executable runtime logic. Coverage-floor excluded like `ranked-item.ts`;
// runtime logic here would silently bypass the floor. Put logic in ask-explain-recorder.ts.

/** Why a candidate did or did not reach the model. Order matters — see spec §4.6. */
export type CandidateOutcome =
  | "shown"
  /** Ranked outside the top K of the primary probe, so it never entered `byId` at all. */
  | "cut: probe slice"
  /** In `byId`, dropped by the final cap. */
  | "cut: over cap"
  /** In `byId` and inside the budget by arrival order, displaced by per-service round-robin. */
  | "cut: service fairness";

export type ContributingPass =
  | { readonly kind: "primary-hybrid" }
  | { readonly kind: "quoted"; readonly query: string }
  /** The question named a kind of item (`run-ask/item-kinds.ts`); `type` is its index type. */
  | { readonly kind: "item-kind"; readonly type: string }
  /** Issues and pull requests read as a list: of one repository, in one state, or both. */
  | { readonly kind: "listed"; readonly slug?: string; readonly state?: string }
  | { readonly kind: "fallback-term"; readonly term: string };

export type LocalCandidate = {
  readonly sourceId: string;
  readonly service: string;
  readonly indexedType: string;
  readonly title: string;
  /** Absent for repo-slug rows: that projection does not select modified_at (spec §2.4). */
  readonly modifiedAt?: number;
  /** Absent for repo-slug rows: no score was ever computed for them (spec §2.4). */
  readonly score?: number;
  readonly matchScore?: number;
  readonly recencyComponent?: number;
  readonly servicePriorityComponent?: number;
  readonly scoringFormula?: "hybrid_rrf" | "fts_rank";
  readonly pass: ContributingPass;
  readonly outcome: CandidateOutcome;
};

/**
 * What the PRIMARY search of a local-context probe actually did — the `retrieval` block
 * `searchRankedAsync` built (see `index/search-retrieval.ts`) plus the gateway's own wording for it.
 * The candidates' `scoringFormula` cannot carry this: a search whose query embedding timed out is
 * keyword-only while every row still says `hybrid_rrf`.
 */
export type PrimaryRetrieval = {
  readonly vectorRanked: boolean;
  readonly reason: string | null;
  readonly partial: "local_timeout" | "remote_timeout" | null;
  readonly backfill: { readonly done: number; readonly total: number } | null;
  readonly notes: readonly string[];
};

export type CollectedToolCall = {
  readonly toolId: string;
  readonly service: string;
  readonly status: "ok" | "error";
  readonly durationMs: number;
  /** Already `redactAuditPayload`-scrubbed by the collector (spec §4.5). */
  readonly paramsJson: string | null;
  /** Present only for `searchLocalIndex` calls, which rank internally (spec §2.5). */
  readonly ranking?: {
    readonly totalMatches: number;
    readonly itemsInWindow: number;
    readonly sourceSummary: ReadonlyArray<{ service: string; type: string; count: number }>;
  };
};

export type BaseExplainRecord = {
  readonly askedAt: number;
  readonly durationMs: number;
  readonly question: string;
  /**
   * `local` means "some client on this machine's socket". A cli/desktop split is not used here: the
   * MCP adapter declares `mcp` and the desktop's Tauri bridge declares `ui`, but a plain
   * `nimbus ask` arrives undeclared, and a declared kind is a client's word, not a fact. `chatops` is a fact — gateway-main binds that path with `clientId: "chatops"`.
   * Spec §4.3.
   */
  readonly source: "chatops" | "local";
  readonly persona: string;
  /**
   * OPTIONAL, deliberately: the `empty_index` route and a failure at the classification stage
   * never resolve a model at all. Requiring this would force the recorder to fabricate
   * `{ provider: "none", model: "none", isLocal: true }` — inventing a route that did not
   * happen, in a report whose entire purpose is not doing that. Absent means "no model route
   * was resolved", and the renderer says so.
   */
  readonly modelRoute?: {
    readonly provider: string;
    readonly model: string;
    readonly isLocal: boolean;
    /** Set when a higher-priority route was down and this one answered (`describeSkippedRoutes`). */
    readonly fallbackFrom?: string;
  };
  readonly classifier:
    | { readonly called: false; readonly reason: string }
    | {
        readonly called: true;
        readonly intent: string;
        readonly confidence: number;
        readonly entities: Readonly<Record<string, string>>;
        readonly destination: string;
      };
  /** The sources the question limited the answer to; `missing`: those that hold nothing. */
  readonly sources?: {
    readonly services: readonly string[];
    readonly strict: boolean;
    readonly missing: readonly string[];
  };
  /** Set when the local router threw and the turn silently re-ran on the agent (spec §4.2). */
  readonly fallbackFromLocalRouter?: { readonly error: string };
  /**
   * Set when the agent's step budget (`NIMBUS_ASK_MAX_STEPS`) stopped the turn while the model
   * still wanted tools — the reply then carries a deterministic "may be incomplete" line. `used`
   * is the step count the agent reported; absent means the budget did not cut the turn short.
   */
  readonly stepBudgetExhausted?: { readonly cap: number; readonly used: number };
};

/**
 * What a local indexed-context probe found and how much of it reached the prompt. It is the body of
 * the `local_context` route and, on the local-router fallback path, the `localContextAlsoGiven`
 * block of an `agent_tools` turn.
 */
export type LocalContextProbe = {
  readonly searchTerms: string;
  readonly primaryRetrieval: PrimaryRetrieval;
  readonly fallbackTermFired?: string;
  /**
   * `atLeast` is the field that forces this to be included at all: it says the primary
   * probe itself hit its ceiling, so `total` is a FLOOR, not an exact count. Without it a
   * renderer's only options are staying silent about how much was withheld on a fallback
   * turn, or deriving an approximate total from the pool and printing an exact
   * "12 of 40" where the honest statement is "12 of at least 40" — overclaiming an exact
   * total is exactly the class of defect this feature exists to expose. `shown` and
   * `total` are each roughly derivable from the pool, but `atLeast` is not derivable from
   * it at all.
   */
  readonly truncation: {
    readonly shown: number;
    readonly total: number;
    readonly atLeast: boolean;
  };
  readonly pool: readonly LocalCandidate[];
  readonly discardedTail: ReadonlyArray<{ service: string; type: string; count: number }>;
};

export type AskExplainRecord = BaseExplainRecord &
  (
    | { readonly route: "empty_index" }
    | ({ readonly route: "local_context" } & LocalContextProbe)
    | {
        readonly route: "agent_tools";
        readonly toolCalls: readonly CollectedToolCall[];
        /**
         * Present only when a local indexed-context probe was ALSO built for this turn — which
         * can only happen on the local-router fallback path: `shouldBuildLocalContext` is false
         * whenever the turn goes straight to the agent, so a non-fallback `agent_tools` turn has
         * no pool here and the field stays absent. `promptWithContext` is built ONCE, above the
         * router-vs-agent fork (`run-conversational-agent.ts`), and the SAME `promptArg` is
         * handed to the agent on fallback — so when present, this pool genuinely reached the
         * model's prompt on this turn, not merely something Nimbus computed and threw away.
         * Absent means none was built, never that one was lost (spec §4.2).
         */
        readonly localContextAlsoGiven?: LocalContextProbe;
      }
    | { readonly route: "plan_dispatch"; readonly plan: string }
    | {
        readonly route: "failed";
        readonly stage: "classification" | "retrieval" | "model" | "dispatch";
        readonly error: string;
        /**
         * Present only for a "dispatch"-stage failure: the plan that was being dispatched when
         * the throw happened. `runAskInner` builds `partial.route = { kind: "plan_dispatch",
         * plan }` before calling `dispatchPlan`, and without threading it through here that
         * capture is discarded on exactly the arm a reader needs it most — a connector or
         * executor failure with no record of what was being attempted.
         */
        readonly plan?: string;
      }
  );
