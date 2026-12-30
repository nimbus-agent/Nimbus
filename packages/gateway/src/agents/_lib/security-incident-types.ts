// The `nimbus incident security <id>` brief (Phase 12 Wave 3, I73). Indicators are given as they were seen, so a script
// can use them; the renderer defangs them. Every other string from the index is hardened.
import type { GapNote } from "@nimbus-dev/sdk";

import type { FindingSeverity } from "../../security/findings/normalize.ts";
import type { RegionNotRead } from "./guardduty-coverage.ts";
import type { PostureSourceState } from "./posture-types.ts";

/** A list cut for reading: `shown` of its `total`. */
export interface Listed<T> {
  readonly rows: readonly T[];
  readonly shown: number;
  readonly total: number;
}

export const INCIDENT_LIST_SHOWN = 50;

export function listed<T>(all: readonly T[], max: number = INCIDENT_LIST_SHOWN): Listed<T> {
  const rows = all.slice(0, max);
  return { rows, shown: rows.length, total: all.length };
}

export type SecurityIncidentSource =
  "firehydrant" | "pagerduty" | "jira" | "wiz" | "guardduty" | "gitguardian" | "okta";

/** What the brief is about, as resolved from the id. Strings are raw. */
export interface IncidentSubject {
  readonly source: SecurityIncidentSource;
  /** The index item's id, or `okta:<uuid>`. */
  readonly ref: string;
  readonly providerId: string;
  readonly title: string;
  /** Title and body, and what of the metadata can tie an Okta event to it. Empty for an Okta event itself. */
  readonly text: string;
  readonly severity: string | null;
  readonly status: string | null;
  readonly startedAt: number;
  /** False: the source gives no start, and the last change stands in for it. */
  readonly startKnown: boolean;
  readonly endedAt: number | null;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export type IndicatorKind = "ip" | "url" | "sha256";

export interface IndicatorRow {
  readonly kind: IndicatorKind;
  readonly value: string;
  readonly count: number;
  readonly seenIn: readonly SecurityIncidentSource[];
}

export interface SignInEventRow {
  readonly at: number;
  readonly type: string;
  readonly result: string | null;
  readonly reason: string | null;
  readonly account: string | null;
  readonly ip: string | null;
  /** Country and network, as Okta saw them. */
  readonly from: string | null;
  readonly proxy: boolean;
  readonly threatSuspected: boolean;
  /** The incident's own event, when the brief is about one. */
  readonly own: boolean;
}

export interface AffectedServiceRow {
  readonly id: string;
  readonly owners: readonly string[];
}

export interface ExposedRow {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly kind: "threat" | "toxic combination";
  readonly resource: string;
  readonly service: string;
}

export interface DeployRow {
  readonly service: string;
  readonly environment: string;
  readonly sha: string;
  readonly startedAt: number;
  readonly conclusion: string;
  /** Open findings of the service's repositories now. */
  readonly critical: number;
  readonly high: number;
}

/** Why sections about services are empty when they are. */
export type ServicesState = "known" | "source_has_none" | "none_named" | "none_matched";

export interface SecurityIncidentBrief {
  kind: "security_incident";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  query: { id: string; sinceMs: number };
  incident: {
    readonly source: SecurityIncidentSource;
    readonly ref: string;
    readonly title: string;
    readonly severity: string | null;
    readonly status: string | null;
    readonly startedAt: number;
    readonly startKnown: boolean;
    readonly endedAt: number | null;
  };
  window: { readonly from: number; readonly to: number };
  indicators: Listed<IndicatorRow>;
  /** Private, loopback and reserved addresses. */
  internalAddresses: Listed<IndicatorRow>;
  signInEvents: Listed<SignInEventRow>;
  services: Listed<AffectedServiceRow> & {
    readonly state: ServicesState;
    /** Names or ids the source gave that match no service. */
    readonly unmatched: readonly string[];
  };
  exposed: Listed<ExposedRow>;
  deploys: Listed<DeployRow>;
  /** What the deployments were checked with. */
  deployCheck: {
    /** Indexed deployments of the services in the window, with or without findings. */
    readonly deployments: number;
    /** Scanners whose findings are in the index, by name. */
    readonly read: readonly string[];
    /** Scanners that are connected and could not be read. */
    readonly unread: readonly string[];
  };
  runbooks: Listed<string> & { readonly refusedFiles: number };
  /** The incident-engine record of this trigger, when there is one. */
  record: { readonly id: string; readonly status: string } | null;
  /** What the owner may run. Text only: nothing here has been run. */
  commands: readonly string[];
  /** Accounts in the related events beyond those the commands name. */
  accountsNotNamed: number;
  coverage: {
    readonly sources: readonly {
      readonly source: SecurityIncidentSource;
      readonly state: PostureSourceState;
      readonly lastSyncMs: number | null;
      /** The last read stopped with more to read; `unknown`: nothing says whether it did. */
      readonly cut: boolean | "unknown";
    }[];
    /** For a GuardDuty threat: the Regions it was not read whole in. */
    readonly guarddutyNotRead: readonly RegionNotRead[];
    /** Part of the window is older than what is kept of Okta's log. */
    readonly eventsExpired: boolean;
  };
}
