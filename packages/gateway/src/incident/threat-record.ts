import type { Database } from "bun:sqlite";

import { renderThreatRecord } from "../agents/_lib/threat-record-render.ts";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { parseJsonObject } from "../util/json-object.ts";
import { type AssembleOutcome, IncidentError } from "./assemble.ts";
import {
  type BindingBlock,
  INCIDENT_SCHEMA_VERSION,
  type IncidentRecordV1,
  type TriggerBlock,
} from "./incident-record-types.ts";
import { upsertIncidentRecord } from "./incident-store.ts";
import { oneLine } from "./lanes/caps.ts";
import { citedServicesOf, recordHash } from "./record-provenance.ts";
import { isThreatPair, type ThreatService } from "./threat-sources.ts";

/**
 * The record of one security threat (Phase 12, I75): what it is, since when, which service, and how it stands. None of
 * the lanes of an outage applies, so each is there and says `threat`. From reading the item to storing the record there
 * is no pause, so an erasure cannot fall in between.
 */

/** Bump when what is stored changes: it is inside the hash, so the next look writes a new version. */
const THREAT_ENGINE_VERSION = 1;

export type AssembleThreatDeps = {
  readonly db: Database;
  readonly loadServiceConfigs: () => ReadonlyMap<string, ServiceConfig>;
};

type ItemRow = {
  readonly id: string;
  readonly service: string;
  readonly type: string;
  readonly external_id: string;
  readonly title: string;
  readonly url: string | null;
  readonly metadata: string | null;
};

const textOf = (v: unknown): string | null => (typeof v === "string" ? oneLine(v, 60) : null);
const timeOf = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** The configured service a tag names: exactly, else the only one that differs in capitals alone. */
function serviceNamed(tag: string, configs: ReadonlyMap<string, ServiceConfig>): string | null {
  if (configs.has(tag)) return tag;
  const alike = [...configs.keys()].filter((id) => id.toLowerCase() === tag.toLowerCase());
  return alike.length === 1 ? (alike[0] ?? null) : null;
}

function bindingOf(tag: unknown, configs: ReadonlyMap<string, ServiceConfig>): BindingBlock {
  const service = typeof tag === "string" ? serviceNamed(tag, configs) : null;
  if (service === null) {
    return { bound: false, service: null, via: null, unboundReason: "unknown" };
  }
  return { bound: true, service, via: "resource_tag", unboundReason: null };
}

function triggerOf(
  row: ItemRow,
  service: ThreatService,
  meta: Readonly<Record<string, unknown>>,
): TriggerBlock {
  // lane-census: scope=threat service=guardduty
  const { state, severity, first_seen_ms: began, closed_at_ms: closed } = meta;
  const beganMs = timeOf(began);
  const closedMs = timeOf(closed);
  const word = textOf(severity);
  return {
    itemId: row.id,
    service,
    type: row.type,
    providerId: oneLine(row.external_id),
    title: oneLine(row.title),
    url: row.url,
    status: state === "open" ? "open" : "closed",
    statusRaw: textOf(state),
    severity: word,
    severityRaw: word,
    opened: { ms: beganMs, basis: beganMs === null ? "none" : "provider" },
    closed: { ms: closedMs, basis: closedMs === null ? "none" : "observed" },
    firstObservedMs: null,
    assigneeCount: null,
    slaStatus: null,
  };
}

function recordOf(trigger: TriggerBlock, binding: BindingBlock, nowMs: number): IncidentRecordV1 {
  const skipped = "threat";
  return {
    schema: INCIDENT_SCHEMA_VERSION,
    engine: THREAT_ENGINE_VERSION,
    trigger,
    binding,
    change: { skipped, deployment: null, graphCorrelated: null, pr: null, ci: null },
    chat: { skipped, fromMs: null, terms: [], termsSource: "none", total: 0, messages: [] },
    prior: { skipped, total: 0, incidents: [] },
    concurrent: { skipped, total: 0, records: [] },
    data: null,
    onCall: {
      status: "skipped",
      resolvedVia: null,
      youAreOnCall: null,
      current: [],
      next: [],
      rule: "on_call_now",
    },
    history: { startsMs: null, total: 0, truncated: 0, rows: [] },
    gaps: [],
    counts: {
      chat: 0,
      prior: 0,
      concurrent: 0,
      history: 0,
      dataLineage: 0,
      dataOrchestration: 0,
      dataPrs: 0,
    },
    version: 0,
    assembledAtMs: nowMs,
    freshness: { rows: [], chatToMs: null, onCallStale: null },
  };
}

/** Make or refresh the record of one threat. */
export function assembleThreat(
  deps: AssembleThreatDeps,
  itemId: string,
  nowMs: number,
): AssembleOutcome {
  const configs = deps.loadServiceConfigs();
  const row = deps.db
    .query<ItemRow, [string]>(
      "SELECT id, service, type, external_id, title, url, metadata FROM item WHERE id = ?",
    )
    .get(itemId);
  if (row === null) return { outcome: "missing" };
  if (!isThreatPair(row.service, row.type)) {
    throw new IncidentError("ERR_INCIDENT_NOT_A_TRIGGER", `${row.id} is not a security threat.`);
  }
  const meta = parseJsonObject(row.metadata);
  if (meta === null) throw new Error(`the stored data of ${row.id} cannot be read`);
  // lane-census: scope=threat service=guardduty
  const binding = bindingOf(meta["resource_service"], configs);
  const record = recordOf(triggerOf(row, row.service, meta), binding, nowMs);
  const result = upsertIncidentRecord(deps.db, {
    record,
    markdown: renderThreatRecord(record),
    recordSha256: recordHash(record),
    citedServices: citedServicesOf(record),
    nowMs,
  });
  return { ...result, triggerItemId: row.id };
}
