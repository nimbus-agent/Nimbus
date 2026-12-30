// The capabilities only the `guardduty` sync has: which threats the index holds. Kept out of `sync-capabilities.ts`,
// which spreads them in. Items are written through `upsertItem`. Refused for every other service. Reads only.

import type { Database } from "bun:sqlite";
import type { SyncUpsertRow } from "../connectors/_lib/paginated-sync.ts";
import {
  GUARDDUTY_SERVICE_ID,
  THREAT_TYPE,
  type ThreatState,
} from "../connectors/guardduty/threat-mapping.ts";
import { parseJsonObject } from "../util/json-object.ts";

export type StoredThreat = {
  /** GuardDuty's id of the finding. */
  readonly id: string;
  readonly state: ThreatState;
  readonly detectorId: string;
  readonly region: string;
  /** When Nimbus noticed that it is closed. */
  readonly closedAtMs: number | null;
  readonly lastSeenMs: number | null;
  /** It was old when Nimbus first looked. Undefined for one stored before there was such a mark. */
  readonly baseline: boolean | undefined;
  /** What was stored, to be written again with another state. */
  readonly row: SyncUpsertRow;
};

export type WatchedDetector = { readonly detectorId: string; readonly region: string };

export interface ThreatSyncCapabilities {
  /** The open threats of one detector by id, those after `afterId`. */
  storedOpenThreats(
    detectorId: string,
    afterId: string | null,
    limit: number,
  ): readonly StoredThreat[];
  /** Each detector and Region an open threat is stored for. */
  openThreatDetectors(): readonly WatchedDetector[];
  storedThreat(id: string): StoredThreat | null;
}

type Row = {
  readonly external_id: string;
  readonly title: string;
  readonly body_preview: string | null;
  readonly url: string | null;
  readonly canonical_url: string | null;
  readonly modified_at: number;
  readonly synced_at: number;
  readonly metadata: string | null;
};

const COLUMNS =
  "external_id, title, body_preview, url, canonical_url, modified_at, synced_at, metadata";
const STATES: readonly ThreatState[] = ["open", "archived", "gone", "not_watched"];

// lane-census: scope=threat service=guardduty
function threatOf(row: Row): StoredThreat | null {
  const metadata = parseJsonObject(row.metadata);
  const state = STATES.find((s) => s === metadata?.["state"]);
  const detectorId = metadata?.["detector_id"];
  const region = metadata?.["region"];
  const closedAtMs = metadata?.["closed_at_ms"];
  const lastSeenMs = metadata?.["last_seen_ms"];
  const baseline = metadata?.["baseline"];
  if (metadata === null || state === undefined) return null;
  if (typeof detectorId !== "string" || typeof region !== "string") return null;
  return {
    id: row.external_id,
    state,
    detectorId,
    region,
    closedAtMs: typeof closedAtMs === "number" ? closedAtMs : null,
    lastSeenMs: typeof lastSeenMs === "number" ? lastSeenMs : null,
    baseline: typeof baseline === "boolean" ? baseline : undefined,
    row: {
      service: GUARDDUTY_SERVICE_ID,
      type: THREAT_TYPE,
      externalId: row.external_id,
      title: row.title,
      bodyPreview: row.body_preview ?? row.title,
      url: row.url,
      canonicalUrl: row.canonical_url,
      modifiedAt: row.modified_at,
      syncedAt: row.synced_at,
      metadata,
    },
  };
}

// Both queries below ask by a CASE: SQLite may read the two sides of an AND in any order, and a damaged row must not be
// read.

// lane-census: scope=threat service=guardduty
function selectOpen(
  db: Database,
  detectorId: string,
  afterId: string | null,
  limit: number,
): readonly StoredThreat[] {
  return db
    .query<Row, [string, string, string, string, number]>(
      `SELECT ${COLUMNS} FROM item
        WHERE service = ? AND type = ? AND external_id > ?
          AND CASE WHEN json_valid(metadata)
                   THEN json_extract(metadata, '$.state') = 'open' AND json_extract(metadata, '$.detector_id') = ?
                   ELSE 0 END
        ORDER BY external_id LIMIT ?`,
    )
    .all(GUARDDUTY_SERVICE_ID, THREAT_TYPE, afterId ?? "", detectorId, limit)
    .flatMap((row) => threatOf(row) ?? []);
}

// lane-census: scope=threat service=guardduty
function selectDetectors(db: Database): readonly WatchedDetector[] {
  return db
    .query<WatchedDetector, [string, string]>(
      `SELECT DISTINCT json_extract(metadata, '$.detector_id') AS detectorId,
              json_extract(metadata, '$.region') AS region
         FROM item WHERE service = ? AND type = ?
          AND CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.state') = 'open' ELSE 0 END
        ORDER BY region, detectorId`,
    )
    .all(GUARDDUTY_SERVICE_ID, THREAT_TYPE);
}

export function buildThreatSyncCapabilities(
  db: Database,
  serviceId: string,
): ThreatSyncCapabilities {
  if (serviceId !== GUARDDUTY_SERVICE_ID) {
    return refusingThreatSyncCapabilities((what) => {
      throw new Error(`${what} is not available to "${serviceId}".`);
    });
  }
  return {
    storedOpenThreats: (detectorId, afterId, limit) => selectOpen(db, detectorId, afterId, limit),
    openThreatDetectors: () => selectDetectors(db),
    storedThreat: (id) => {
      const row = db
        .query<Row, [string, string]>(
          `SELECT ${COLUMNS} FROM item WHERE service = ? AND external_id = ?`,
        )
        .get(GUARDDUTY_SERVICE_ID, id);
      return row === null ? null : threatOf(row);
    },
  };
}

export function refusingThreatSyncCapabilities(
  refuse: (what: string) => never,
): ThreatSyncCapabilities {
  return {
    storedOpenThreats: () => refuse("storedOpenThreats"),
    openThreatDetectors: () => refuse("openThreatDetectors"),
    storedThreat: () => refuse("storedThreat"),
  };
}
