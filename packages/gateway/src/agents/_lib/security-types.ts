import type { GapNote } from "@nimbus-dev/sdk";

import type {
  FindingKind,
  FindingSeverity,
  FindingSource,
  FindingStatus,
} from "../../security/findings/normalize.ts";

import type { GithubAlertCoverage } from "./github-alert-coverage.ts";
import type { HubCoverage } from "./securityhub-coverage.ts";

/** What `agents.security` accepts; at most one of `target`, `service`, `repo`, `team`. */
export type SecurityInput = {
  target?: string;
  service?: string;
  repo?: string;
  team?: string;
  minSeverity?: FindingSeverity;
  limit?: number;
  includeSuppressed?: boolean;
};

export type SecurityScope =
  | { kind: "all" }
  | { kind: "service"; serviceId: string }
  | { kind: "team"; team: string }
  | { kind: "repo"; repoUrn: string };

/** One ranked finding group. Every string from the index or the caller is already hardened. */
export type SecurityFindingLine = {
  /** An opaque key for the later triage command, not display text; control and format characters are stripped. */
  groupKey: string;
  /**
   * Every member's item id (`<service>:<externalId>`), in member order: what `nimbus security triage` takes.
   * Opaque keys like `groupKey`: control and format characters are stripped; the human line hardens the first.
   */
  itemIds: readonly string[];
  title: string;
  severity: FindingSeverity;
  kind: FindingKind;
  sources: readonly FindingSource[];
  score: number;
  reason: string;
  repoUrn: string | null;
  /** Resource, account and Region of a finding that names no repository; null where its source does not say. */
  place: string | null;
  services: readonly string[];
  sharedRepo: boolean;
  owners: readonly string[];
  fileOwner: string | null;
  packageKey: string | null;
  fixedVersion: string | null;
  status: FindingStatus;
};

export type SecurityBrief = {
  kind: "security";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  query: {
    scope: SecurityScope;
    repos: readonly string[];
    minSeverity: FindingSeverity;
    limit: number;
    includeSuppressed: boolean;
  };
  top: readonly SecurityFindingLine[];
  /** Every ranked group in scope (open and, with `includeSuppressed`, suppressed) before the limit. */
  topTotal: number;
  totalOpen: number;
  /** The open groups in scope by repo: how many repos they sit on, and those no service claims. */
  attribution: { openRepos: number; unclaimed: { findings: number; repos: number } };
  byService: readonly {
    serviceId: string;
    /** False for a claimant of a shared repo that is outside the target's scope. */
    inScope: boolean;
    counts: Readonly<Record<FindingSeverity, number>>;
  }[];
  /** `count` = every open fixable group in scope; `top` is cut at the limit. */
  fixableNow: { count: number; top: readonly SecurityFindingLine[] };
  unattributed: {
    /** Every open one, index-wide. */
    count: number;
    top: readonly SecurityFindingLine[];
    /** How many of them are Security Hub's and not in `top`: a report about a target does not list those. */
    leftOut: number;
  };
  coverage: {
    sources: readonly { source: FindingSource; connected: boolean; lastSyncMs: number | null }[];
    reposWithoutFindings: readonly string[];
    /** What GitHub's own alerts were read of; null when it is not connected or the target has no GitHub repository. */
    github: GithubAlertCoverage | null;
    /** How Security Hub was read; null for a report about a target, and when it is off and nothing of it is stored. */
    securityHub: HubCoverage | null;
  };
};
