/** What a DORA metrics report holds. Types only. */

export type DoraGap =
  | null
  // The service id is in neither `[metrics.dora.<id>]` nor `[ci.service.<id>]`. Distinct from
  // `no_repos`, which means the service EXISTS with no repos bound — a different and much more
  // fixable-looking problem, and the one `unconfiguredEnvelope` used to report for BOTH. See F24b.
  | "unknown_service"
  | "no_pagerduty_mapping"
  | "no_repos"
  | "no_deployment_data"
  | "low_sample"
  | "approximate_lead_time"
  // A merged PR whose forge recorded no merge time (Bitbucket never does), so its lead time cannot
  // be measured. Distinct from "no PRs": the PR exists and is dropped from the sample.
  | "incomplete_merge_data"
  // A resolved PagerDuty incident whose row carries no `resolved_at_ms` (written before the connector
  // recorded it and not yet re-synced), so its repair time cannot be measured. Dropped from the MTTR sample.
  | "incomplete_resolution_data"
  // `excludePrLabels` is set but a MEASURED pull request (one that contributed a lead time) carries
  // no labels array, so the filter could not apply to it. In practice only GitHub rows stored
  // before labels were indexed: GitLab/Bitbucket PRs never reach a lead time today.
  | "pr_labels_unavailable"
  | "mixed_source"
  // A CI provider bound to the service cannot be judged from the index (no writer, or no success
  // signal), so "no deploys" or a low count may only mean we cannot see them. Disclosure only.
  | "ci_not_evaluable";

export type DoraMetricValue = {
  readonly value: number | null;
  readonly unit: string;
  readonly sample: number;
  readonly gap: DoraGap;
};

export type DoraMetricsResult = {
  readonly service: string;
  readonly since_ms: number;
  readonly computed_at: string;
  readonly metrics: {
    readonly deployment_frequency: DoraMetricValue;
    readonly lead_time_for_changes: DoraMetricValue;
    readonly change_failure_rate: DoraMetricValue;
    readonly mttr: DoraMetricValue;
  };
};

export type CiRunRow = {
  id: string;
  service: string;
  external_id: string;
  title: string;
  modified_at: number;
  metadata: string | null;
};

export type AnnotatedDeployRow = {
  id: string;
  modified_at: number;
  metadata: string | null;
};
