// The stored alerts of a monitoring tool, read back as the episodes the next sync continues. The index is
// the only place that holds them: a lost sync cursor starts no second item. Read-only.

import type { Database } from "bun:sqlite";
import type { MuteState, StoredEpisode } from "../connectors/monitoring/alert-episodes.ts";
import { numberField, stringField } from "../connectors/unknown-record.ts";
import { parseJsonObject } from "../util/json-object.ts";

type Row = {
  readonly external_id: string;
  readonly metadata: string | null;
  readonly body_preview: string | null;
};

function muteState(raw: string | undefined): MuteState {
  return raw === "yes" || raw === "no" ? raw : "unknown";
}

function episodeOf(row: Row): StoredEpisode | null {
  const m = parseJsonObject(row.metadata);
  if (m === null) return null;
  const name = stringField(m, "alert_name");
  const keyHash = stringField(m, "key_hash");
  const openedAtMs = numberField(m, "opened_at_ms");
  const lastSeenAtMs = numberField(m, "last_seen_ms");
  if (
    name === undefined ||
    keyHash === undefined ||
    openedAtMs === undefined ||
    lastSeenAtMs === undefined
  ) {
    return null;
  }
  return {
    externalId: row.external_id,
    keyHash,
    key: {
      name,
      service: stringField(m, "alert_service") ?? "",
      environment: stringField(m, "environment") ?? "",
      severity: stringField(m, "severity") ?? "",
    },
    status: m["status"] === "closed" ? "closed" : "open",
    openedAtMs,
    openedExact: m["opened_exact"] === true,
    lastSeenAtMs,
    closedAtMs: numberField(m, "closed_at_ms") ?? null,
    reopenedAtMs: numberField(m, "reopened_at_ms") ?? null,
    instances: numberField(m, "instances") ?? 1,
    baseline: m["baseline"] === true,
    muted: muteState(stringField(m, "muted")),
    preview: row.body_preview ?? "",
  };
}

/**
 * Every open alert of `service`, and those that are over but were last seen after `sinceMs`, or after the time
 * `sinceByKey` has for their key: an alert that fires for months must not bring back what the others did since.
 */
export function selectAlertEpisodes(
  db: Database,
  service: string,
  sinceMs: number,
  sinceByKey: ReadonlyMap<string, number> = new Map(),
): StoredEpisode[] {
  // lane-census: scope=alert service=prometheus,grafana,datadog,cloudwatch
  const rows = db
    .query<Row, [string, string, number]>(
      `WITH listed(key_hash, since_ms) AS MATERIALIZED (SELECT key, value FROM json_each(?))
       SELECT external_id, metadata, body_preview FROM item
        WHERE service = ? AND type = 'alert'
          AND CASE WHEN json_valid(metadata)
                THEN json_extract(metadata, '$.status') IS NOT 'closed'
                  OR json_extract(metadata, '$.last_seen_ms') > ?
                  OR json_extract(metadata, '$.last_seen_ms') > (
                    SELECT since_ms FROM listed
                     WHERE key_hash = json_extract(metadata, '$.key_hash'))
                ELSE 0 END
        ORDER BY id`,
    )
    .all(JSON.stringify(Object.fromEntries(sinceByKey)), service, sinceMs);
  return rows.map(episodeOf).filter((e) => e !== null);
}
