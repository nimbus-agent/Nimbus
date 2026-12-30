import type { GapNote } from "@nimbus-dev/sdk";

import type { PostureCriticality } from "../../config/posture-toml.ts";
import type { FindingSeverity } from "../../security/findings/normalize.ts";
import type { RegionNotRead } from "./guardduty-coverage.ts";
import type { HubRegionNotRead } from "./securityhub-coverage.ts";

/** What `agents.posture` accepts. */
export type PostureInput = { target?: string; minSeverity?: FindingSeverity; limit?: number };

export type PostureLane = "cloud" | "runtime" | "iac";
export type PostureSource = "wiz" | "guardduty" | "securityhub" | "kubernetes" | "trivy";

/** What one run covers. Names are as indexed or configured (NOT hardened): the filters compare them. */
export type PostureScope = {
  readonly kind: "target" | "account" | "cluster" | "all";
  readonly name: string | null;
  /** `all`: every Wiz finding; `none`: no Wiz finding; else a finding in any of these accounts or Wiz projects. */
  readonly cloud:
    | "all"
    | "none"
    | {
        readonly accounts: readonly string[];
        readonly projects: readonly string[];
        /** An account taken from the index is matched exactly; configured names ignore case. */
        readonly exact: boolean;
      };
  readonly cluster: boolean;
  readonly repos: readonly string[];
  readonly criticality: PostureCriticality | null;
};

/** One service as `[ci.service.*]` declares it; `repos` are lower-cased URNs. */
export type PostureService = {
  readonly id: string;
  readonly repos: readonly string[];
  readonly dependsOn: readonly string[];
};

/** One open finding before ranking. Strings are raw. */
export type PostureFinding = {
  readonly lane: PostureLane;
  readonly source: PostureSource;
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly firstSeen: number;
  readonly resource: string;
  /** Account and region, cluster, or repository. */
  readonly place: string;
  readonly wizType: string | null;
  /** AWS says that there is an exploit for it. */
  readonly knownExploit?: boolean;
  readonly businessImpact: string | null;
  /** A service tag or label; `null` when the resource has none. Not used by the `iac` lane. */
  readonly serviceTag: string | null;
  /** The `iac` lane's repository. */
  readonly repo: string | null;
};

export type PostureFactor = {
  readonly value: number;
  readonly known: boolean;
  readonly why: string;
};

/** One ranked finding. Every string from the index is hardened. */
export type PostureLine = {
  id: string;
  lane: PostureLane;
  source: PostureSource;
  title: string;
  severity: FindingSeverity;
  resource: string;
  place: string;
  score: number;
  exploitability: PostureFactor;
  blastRadius: PostureFactor;
  criticality: PostureFactor;
};

export type PostureSourceState =
  | "ok"
  | "off"
  /** Its section of nimbus.toml is refused: only AWS's security services have one that says so here. */
  | "misconfigured"
  | "not_connected"
  | "paused"
  | "unauthenticated"
  | "never_synced"
  | "failing"
  /** In order, but not everywhere: only AWS's security services are read by Region. */
  | "partly_read";

export type PostureLaneSummary = {
  /** False when the target does not cover this lane: it was not looked at. */
  covered: boolean;
  total: number;
  bySeverity: Readonly<Record<FindingSeverity, number>>;
  topResources: readonly { resource: string; place: string; count: number }[];
};

export type PostureBrief = {
  kind: "posture";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  query: {
    scope: { kind: PostureScope["kind"]; name: string | null };
    minSeverity: FindingSeverity;
    limit: number;
  };
  /** Ranked over every lane, cut at the limit. */
  top: readonly PostureLine[];
  /** Every open finding in scope at or above the severity asked for. */
  total: number;
  /** Open findings in scope below it. */
  belowSeverity: number;
  lanes: Readonly<Record<PostureLane, PostureLaneSummary>>;
  coverage: {
    /** The sources this target needs. */
    sources: readonly {
      source: PostureSource;
      state: PostureSourceState;
      lastSyncMs: number | null;
    }[];
    /** The walk over open Wiz issues: cut at its cap, whole, or not known. `null`: Wiz is not needed or not read yet. */
    wizOpenWalk: "cut" | "whole" | "unknown" | null;
    /** Open Wiz findings outside the scope that lack the account or project the scope is matched on. */
    wizUnplaced: number;
    wizUnplacedLack: "account" | "project" | "account or project";
    /** The Regions of `[aws_security]` that GuardDuty was not read whole in. */
    guarddutyNotRead: readonly RegionNotRead[];
    /** Open threats of accounts that cannot be compared with those the scope names. */
    guarddutyUnplaced: number;
    /** The same of Security Hub. */
    securityHubNotRead: readonly HubRegionNotRead[];
    securityHubUnplaced: number;
    /** Why these two are not placed: the target goes by a Wiz project, or by a name, in its table or on the command line. */
    awsUnplacedBy: "project" | "name" | "asked_name";
    /** Workloads indexed before their checks were. */
    uncheckedWorkloads: number;
    /** Open Trivy misconfigurations of a repository that no forge address and no `[security.project_repos]` entry names. */
    trivyUnplaced: number;
    /** Repositories of the target that the last Trivy pass did not read whole, or did not see. */
    reposNotRead: readonly string[];
  };
};
