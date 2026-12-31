/** What every `incident.*` method is given, its error, and the checks of its parameters. */

import type { Database } from "bun:sqlite";
import type { ConfiguredRoot } from "../../debt/debt-types.ts";
import type { GitHistoryReader } from "../../debt/git-history.ts";
import type { IncidentEngine } from "../../incident/incident-engine.ts";
import { resolveIncidentRef } from "../../incident/incident-id.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import type { RecordRow, VersionRow } from "../../incident/incident-store.ts";
import type { Remediation } from "../../incident/remediation.ts";
import type { ThreatEngine } from "../../incident/threat-engine.ts";
import type { ServiceConfig } from "../../metrics/dora-config.ts";
import type { Runbooks } from "../../runbook/runbook-run.ts";
import type { ClientKind } from "../server/client-kind.ts";

export class IncidentRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface IncidentRpcCtx {
  readonly db: Database;
  readonly engine: Pick<IncidentEngine, "assembleNow">;
  /** The records of security threats (I75), for the owner's own way in alone. */
  readonly threats?: Pick<ThreatEngine, "assembleNow">;
  /** The declared `depends_on` of every configured service, read fresh per call (the cascade, IC4). */
  readonly dependsOn: () => ReadonlyMap<string, readonly string[]>;
  /** The declared service configs (IC9a: a service's `sentry_projects`), read fresh per call; absent = unreadable. */
  readonly serviceConfigs?: () => ReadonlyMap<string, ServiceConfig>;
  /** `[security.project_repos]`, read fresh per call, for the open findings `incident.get` counts. */
  readonly projectRepos?: () => Readonly<Record<string, string>>;
  /** A clock for tests; the gateway uses `Date.now`. */
  readonly now?: () => number;
  /** IC5a: the remediation service (proposals, remediate, undo, the advisory switch). Absent: those methods refuse. */
  readonly remediation?: Remediation;
  /** IC6: the owner's runbooks (list, run one step, mark a check done). Absent: those methods refuse. */
  readonly runbooks?: Runbooks;
  /**
   * `incident.debt` (IC7b): the owner's own `[[filesystem.roots]]`, read fresh per call, and the git reader
   * (default: the real one in `debt/git-history.ts`). Absent: the method answers `ERR_DEBT_UNAVAILABLE`.
   */
  readonly debt?: {
    readonly roots: () => readonly ConfiguredRoot[];
    readonly git?: GitHistoryReader;
    readonly now?: () => number;
  };
}

/** Null when the settings cannot be read. */
export function readServiceConfigs(ctx: {
  readonly serviceConfigs?: IncidentRpcCtx["serviceConfigs"];
}): ReadonlyMap<string, ServiceConfig> | null {
  try {
    return ctx.serviceConfigs === undefined ? null : ctx.serviceConfigs();
  } catch {
    return null;
  }
}

export type IncidentRpcCaller = { readonly kind: ClientKind; readonly clientId?: string };

export const INCIDENT_LIST_DEFAULT = 50;
export const INCIDENT_LIST_MAX = 200;

export type IncidentSummary = {
  readonly id: string;
  readonly triggerItemId: string;
  readonly triggerService: string;
  readonly service: string | null;
  readonly title: string;
  readonly severity: string | null;
  readonly status: string;
  readonly openedAtMs: number | null;
  readonly version: number;
  readonly assembledAtMs: number;
  readonly checkedAtMs: number;
};

export function summaryOf(r: RecordRow): IncidentSummary {
  return {
    id: r.id,
    triggerItemId: r.trigger_item_id,
    triggerService: r.trigger_service,
    service: r.service,
    title: r.title,
    severity: r.severity,
    status: r.status,
    openedAtMs: r.opened_at_ms,
    version: r.version,
    assembledAtMs: r.assembled_at_ms,
    checkedAtMs: r.checked_at_ms,
  };
}

function parseRecord(row: RecordRow): IncidentRecordV1 | null {
  try {
    return JSON.parse(row.record_json) as IncidentRecordV1;
  } catch {
    return null;
  }
}

/** What `incident.get` answers of every stored record, an outage's or a threat's. */
export function storedRecord(db: Database, row: RecordRow, versions: readonly VersionRow[]) {
  return {
    summary: summaryOf(row),
    record: parseRecord(row),
    markdown: row.markdown,
    versions: versions.map((v) => ({
      version: v.version,
      assembledAtMs: v.assembled_at_ms,
      sha256: v.record_sha256,
    })),
    triggerStillIndexed:
      db.query("SELECT 1 AS n FROM item WHERE id = ?").get(row.trigger_item_id) !== null,
  };
}

export function requireKeys(
  method: string,
  params: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (params === undefined) return {};
  if (params === null || typeof params !== "object" || Array.isArray(params)) {
    throw new IncidentRpcError(-32602, `${method} requires an object payload`);
  }
  const p = params as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!allowed.includes(key)) {
      throw new IncidentRpcError(-32602, `${method}: unknown parameter "${key}"`);
    }
  }
  return p;
}

export function parseId(method: string, p: Record<string, unknown>): string {
  const raw = p["id"];
  if (typeof raw !== "string" || raw.trim() === "" || raw.length > 256) {
    throw new IncidentRpcError(-32602, `${method}: id must be a non-empty string`);
  }
  return raw.trim();
}

export function ambiguous(candidates: readonly string[]): IncidentRpcError {
  return new IncidentRpcError(
    -32602,
    `ERR_INCIDENT_AMBIGUOUS: that id names more than one item (${candidates.join(", ")}); use the full item id`,
  );
}

export function notATrigger(itemId: string): IncidentRpcError {
  return new IncidentRpcError(
    -32602,
    `ERR_INCIDENT_NOT_A_TRIGGER: ${itemId} is not a PagerDuty incident, Jira Service Management alert, Sentry issue, data-quality item or alert of Prometheus, Grafana, Datadog or CloudWatch`,
  );
}

export function parseVersion(method: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000_000) {
    throw new IncidentRpcError(-32602, `${method}: version must be a positive integer`);
  }
  return v;
}

/** The stored record that `id` names, or a typed error. */
export function storedRecordId(db: Database, method: string, p: Record<string, unknown>): string {
  const ref = resolveIncidentRef(db, parseId(method, p));
  if (ref.kind === "ambiguous") throw ambiguous(ref.candidates);
  if (ref.kind === "not_a_trigger") throw notATrigger(ref.itemId);
  if (ref.kind !== "record") {
    throw new IncidentRpcError(-32602, "ERR_INCIDENT_NOT_FOUND: no record is stored for that id");
  }
  return ref.recordId;
}
