import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";

import { serviceFreshness } from "../agents/_lib/briefing-sources.ts";
import { CI_BY_PROVIDER } from "../graph/deployment-edges.ts";
import { canonicalJson } from "../util/canonical-json.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import {
  coreOf,
  type Freshness,
  type IncidentRecordV1,
  type RecordCounts,
} from "./incident-record-types.ts";
import { CHAT_SERVICES } from "./lanes/chat.ts";

/** What is derived from a finished record: the tools it quotes, how fresh they are, its counts and its hash. */

/** Every tool whose text the record quotes: removing one of them erases the record. */
export function citedServicesOf(record: IncidentRecordV1): string[] {
  const out = new Set<string>([record.trigger.service]);
  const c = record.change;
  if (c.deployment !== null) out.add(c.deployment.provider);
  if (c.pr !== null) out.add(c.pr.service);
  if (c.ci !== null) out.add(c.ci.service);
  for (const m of record.chat.messages) out.add(m.service);
  for (const p of record.prior.incidents) out.add(p.service);
  for (const r of record.alsoReported?.items ?? []) out.add(r.service);
  // The on-call lane holds PagerDuty (or JSM) shift names and has no source field, so a record that lists
  // people cites PagerDuty: removing PagerDuty erases it, conservatively.
  if (record.onCall.current.length > 0 || record.onCall.next.length > 0) out.add("pagerduty");
  if (record.data !== null) {
    for (const o of record.data.orchestration) out.add(o.service);
    for (const p of record.data.prs) out.add(p.service);
    if ((record.data.totals.dbtTests ?? 0) > 0) out.add("dbt");
  }
  return [...out].sort(codeUnitCompare);
}

/** When each tool behind the record was last read. */
export function freshnessOf(
  db: Database,
  record: IncidentRecordV1,
  nowMs: number,
  onCallStale: boolean | null,
): Freshness {
  const ids = new Set<string>([record.trigger.service]);
  if (record.binding.bound) ids.add("github");
  const change = record.change;
  // A deployment is reported, never synced: what can lag behind is the connector that brings its CI run.
  const ciService = CI_BY_PROVIDER[change.deployment?.provider ?? ""]?.service;
  if (ciService !== undefined) ids.add(ciService);
  if (change.pr !== null) ids.add(change.pr.service);
  if (change.ci !== null) ids.add(change.ci.service);
  for (const r of record.alsoReported?.items ?? []) ids.add(r.service);
  const chat = serviceFreshness(db, CHAT_SERVICES);
  const connectedChat = chat.filter((c) => c.connected);
  if (record.chat.skipped === null) {
    for (const c of connectedChat) ids.add(c.id);
    if (connectedChat.length === 0) ids.add("slack");
  }
  if (record.trigger.service === "pagerduty") ids.add("pagerduty");
  const rows = serviceFreshness(db, [...ids].sort(codeUnitCompare)).map((f) => ({
    service: f.id,
    connected: f.connected,
    lastSyncMs: f.lastSyncMs,
  }));
  return {
    rows,
    chatToMs: record.chat.skipped === null ? nowMs : null,
    onCallStale,
  };
}

/** SHA-256 over the canonical JSON of the factual core only (`CORE_KEYS`). */
export function recordHash(record: IncidentRecordV1): string {
  return createHash("sha256")
    .update(canonicalJson(coreOf(record)), "utf8")
    .digest("hex");
}

export function countsOf(record: IncidentRecordV1): RecordCounts {
  const d = record.data;
  return {
    chat: record.chat.total,
    prior: record.prior.total,
    concurrent: record.concurrent.total,
    history: record.history.total,
    dataLineage: d === null ? 0 : d.totals.lineage,
    dataOrchestration: d === null ? 0 : d.totals.orchestration,
    dataPrs: d === null ? 0 : d.totals.prs,
  };
}
