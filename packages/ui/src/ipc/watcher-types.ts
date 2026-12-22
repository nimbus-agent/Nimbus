/** Wire shapes of the watcher methods. */

export type GraphRelationKind = "owned_by" | "upstream_of" | "downstream_of";

export interface CandidateRelation {
  readonly relation: GraphRelationKind;
  readonly description: string;
  readonly underlyingRelationTypes: readonly string[];
}

export interface WatcherCandidateRelationsResult {
  readonly relations: ReadonlyArray<CandidateRelation>;
}

export interface WatcherValidateConditionResult {
  readonly matchCount: number;
}

export interface WatcherSummary {
  readonly id: string;
  readonly name: string;
  readonly enabled: number;
  readonly condition_type: string;
  readonly condition_json: string;
  readonly action_type: string;
  readonly action_json: string;
  readonly created_at: number;
  readonly last_checked_at: number | null;
  readonly last_fired_at: number | null;
  readonly graph_predicate_json: string | null;
}

export interface WatcherListResult {
  readonly watchers: ReadonlyArray<WatcherSummary>;
}

export interface WatcherHistoryEntry {
  readonly firedAt: number;
  readonly conditionSnapshot: string;
  readonly actionResult: string;
}

export interface WatcherListHistoryResult {
  readonly events: ReadonlyArray<WatcherHistoryEntry>;
}

export interface WatcherCreateParams {
  readonly name: string;
  readonly conditionType: string;
  readonly conditionJson: string;
  readonly actionType: string;
  readonly actionJson: string;
  readonly graphPredicateJson?: string;
}

export interface WatcherCreateResult {
  readonly id: string;
}
