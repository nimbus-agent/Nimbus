/** The shape of an on-call handoff and of the options it is asked with. */

import type { OncallSource } from "../oncall-shift-types.ts";
import type { WorkSnapshotService } from "../work-snapshot-store.ts";

export type HandoffSource = "pagerduty" | "jsm";
export type HandoffWindowBasis = "explicit" | "own_shift" | "default";

export interface HandoffWindow {
  fromMs: number;
  toMs: number;
  basis: HandoffWindowBasis;
  /** One sentence saying which window was used and why. */
  reason: string;
}

/** What a service filter needs from `[ci.service.<id>]` / `[metrics.dora.<id>]`. */
export interface HandoffServiceBinding {
  serviceId: string;
  pagerdutyServices: readonly string[];
  jsmAlertTags: readonly string[];
  incidentWindowMinutes: number;
}

export interface HandoffShift {
  source: OncallSource;
  userName: string;
  scheduleName: string | null;
  policyName: string | null;
  level: number | null;
  startMs: number | null;
  endMs: number | null;
  isMe: boolean;
}

export interface HandoffShiftSection {
  status: "ok" | "none_on_call" | "no_match" | "no_data";
  mine: HandoffShift[];
  onCallNow: HandoffShift[];
  next: HandoffShift[];
  sources: Array<{ source: OncallSource; oldestFetchedMs: number | null; stale: boolean }>;
}

export type HandoffEventKind = "opened" | "state_changed" | "resolved" | "removed";

export interface HandoffEvent {
  kind: HandoffEventKind;
  source: HandoffSource;
  itemId: string;
  title: string;
  url: string | null;
  atMs: number;
  /** `provider`: the provider's own time. `observed`: the time the sync saw it, which can be later. */
  atBasis: "provider" | "observed";
  key: string | null;
  from: string | null;
  to: string | null;
}

export interface HandoffOpenItem {
  source: HandoffSource;
  itemId: string;
  title: string;
  url: string | null;
  status: string | null;
  severity: string | null;
  openedAtMs: number | null;
  acknowledged: boolean | null;
}

export interface HandoffDeployment {
  id: string;
  title: string;
  url: string | null;
  serviceId: string;
  environment: string;
  provider: string;
  conclusion: string;
  startedAtMs: number;
  sha: string;
}

export type HandoffWatchReason = "reopened" | "changed_state_repeatedly";

export interface HandoffWatchItem {
  reason: HandoffWatchReason;
  source: HandoffSource;
  itemId: string;
  title: string;
  url: string | null;
  detail: string;
}

export interface HandoffDeployCorrelation {
  deployment: HandoffDeployment;
  items: Array<{
    source: HandoffSource;
    itemId: string;
    title: string;
    openedAtMs: number;
    stillOpen: boolean;
  }>;
}

export interface HandoffDueItem {
  service: WorkSnapshotService;
  itemId: string;
  title: string;
  url: string | null;
  dueMs: number;
  overdue: boolean;
}

export interface HandoffGap {
  code: string;
  detail: string;
}

export interface HandoffFreshness {
  source: string;
  lastSyncMs: number | null;
}

export interface HandoffCounted<T> {
  items: T[];
  total: number;
}

export interface OncallHandoffResult {
  status: "ok" | "no_match";
  asOfMs: number;
  window: HandoffWindow;
  service: string | null;
  /** `no_match` only: configured service ids to retry with. */
  known: string[];
  shift: HandoffShiftSection;
  events: HandoffCounted<HandoffEvent>;
  deployments: HandoffCounted<HandoffDeployment>;
  stillOpen: HandoffCounted<HandoffOpenItem>;
  watch: {
    flagged: HandoffCounted<HandoffWatchItem>;
    deploysWithIncidents: HandoffCounted<HandoffDeployCorrelation>;
    due: HandoffCounted<HandoffDueItem>;
  };
  freshness: HandoffFreshness[];
  historyStartsMs: number | null;
  gaps: HandoffGap[];
}

export interface OncallHandoffOptions {
  nowMs: number;
  sinceMs?: number;
  untilMs?: number;
  /** A configured service id (or a PagerDuty service id). Absent = everything indexed. */
  service?: string;
  serviceConfigs?: readonly HandoffServiceBinding[];
  /** IANA zone for date-only due dates; defaults to the gateway zone. */
  zone?: string;
}
