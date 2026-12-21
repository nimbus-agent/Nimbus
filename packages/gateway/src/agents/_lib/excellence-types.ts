import type { GapNote } from "@nimbus-dev/sdk";

import type { Sourced } from "../../servicecatalog/service-view.ts";

/** A lane's result: its data, or the reason it could not be computed (never a 0 for "unknown"). */
export type Lane<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

export type ExcellenceService = {
  readonly id: string;
  readonly declared: boolean;
  readonly owners: readonly Sourced<string>[];
};

/**
 * Recent change of one declared service, in one of three cases. `active` counts merged PRs and
 * deploys (integer counts), a null half carrying its gap; `quiet` recorded none; `not_measurable`
 * cannot be measured at all (the gaps say why). Only `active` services are ranked.
 */
export type ChangeRow =
  | {
      readonly id: string;
      readonly kind: "active";
      readonly prs: number | null;
      readonly prGap: string | null;
      readonly deploys: number | null;
      readonly deployGap: string | null;
      readonly total: number;
    }
  | { readonly id: string; readonly kind: "quiet" }
  | { readonly id: string; readonly kind: "not_measurable"; readonly gaps: readonly string[] };

export type DoraMetricRow = {
  readonly name: string;
  readonly value: number | null;
  readonly unit: string;
  readonly gap: string | null;
};

export type DoraServiceRow = { readonly id: string; readonly metrics: readonly DoraMetricRow[] };

export type FlagsSummary =
  | { readonly kind: "unbound" }
  | {
      readonly kind: "counts";
      readonly stale: number;
      readonly fresh: number;
      readonly notJudged: number;
      readonly archived: number;
      readonly notApplicable: number;
      /** Up to 10 stale flags, oldest change first. */
      readonly staleKeys: readonly string[];
      /** Bound flag providers that returned no rows and are not synced. */
      readonly unsynced: readonly string[];
      /** Bound flag providers that are synced but whose bindings matched no rows. */
      readonly zeroRows: readonly string[];
      /** One line per binding whose provider has rows but which itself matches none (`<service>: <binding> ...`). */
      readonly emptyBindings: readonly string[];
      /** Scoped declared services that bind no feature flags. */
      readonly unboundServices: readonly string[];
    };

export type IncidentRow =
  | {
      readonly id: string;
      readonly kind: "count";
      readonly open: number;
      readonly capped: boolean;
      /** Records of the synced sources whose status could not be determined: shown beside `open`, never as 0. */
      readonly unknown: number;
      /** Bound incident sources not synced (the count covers the others). */
      readonly unsynced: readonly string[];
    }
  | { readonly id: string; readonly kind: "no_bindings" }
  /** A bound source has synced, but the incident engine has assembled no record at all yet: unknown, never 0. */
  | {
      readonly id: string;
      readonly kind: "no_data";
      /** Bound incident sources not synced, named as on a count. */
      readonly unsynced: readonly string[];
    }
  /** Every incident source the service binds is unsynced: no count is honest. */
  | { readonly id: string; readonly kind: "unsynced"; readonly sources: readonly string[] };

/**
 * Phase 12 slice 9: the open security findings of one declared service, display-only (nothing else in
 * the brief reads it). `counts` is over the deduplicated open groups (`listFindingGroups`) on the
 * service's forge repos: `oldestCritical` is null when none is critical, `shared` names the OTHER
 * declared services claiming one of those repos, and `uncoveredRepos` lists the repos with no finding
 * of any status (never folded into a 0). `no_repos`: the service binds no forge repository.
 * `no_scanner_data`: none of its repos has a finding of any status, so the index cannot tell "no
 * scanner" from "a scanner that found nothing": never a 0.
 */
export type SecurityLaneRow =
  | {
      readonly id: string;
      readonly kind: "counts";
      readonly critical: number;
      readonly high: number;
      readonly oldestCritical: { readonly firstSeenMs: number; readonly label: string } | null;
      readonly shared: readonly string[];
      readonly uncoveredRepos: readonly string[];
    }
  | { readonly id: string; readonly kind: "no_repos" }
  | { readonly id: string; readonly kind: "no_scanner_data" };

export type ExcellenceBrief = {
  readonly kind: "excellence";
  readonly agentVersion: 1;
  readonly generatedAt: number;
  readonly latencyMs: number;
  readonly gaps: GapNote[];
  readonly query: {
    readonly service: string | null;
    readonly team: string | null;
    readonly windowDays: number;
  };
  /** The services in scope (declared and catalog-only). */
  readonly services: readonly ExcellenceService[];
  readonly change: Lane<{ readonly rows: readonly ChangeRow[]; readonly top: readonly string[] }>;
  readonly dora: Lane<readonly DoraServiceRow[]>;
  readonly flags: Lane<FlagsSummary>;
  readonly incidents: Lane<readonly IncidentRow[]>;
  /** Filled only for the owner's local CLI or desktop app (owner ruling X1); refused for every other caller. */
  readonly security: Lane<readonly SecurityLaneRow[]>;
};

export type ExcellenceInput = {
  readonly service?: string;
  readonly team?: string;
  readonly windowDays?: number;
};
