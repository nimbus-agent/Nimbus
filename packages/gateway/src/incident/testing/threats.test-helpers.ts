// Threats as the `guardduty` sync stores them, made through its own mapping. Test support.
import type { Database } from "bun:sqlite";
import {
  DETECTOR,
  type FindingOptions,
  finding,
  findingId,
} from "../../connectors/guardduty/testing/findings.ts";
import { mapThreat } from "../../connectors/guardduty/threat-mapping.ts";
import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";

export const threatItemId = (n: number): string => `guardduty:${findingId(n)}`;

export type ThreatOptions = FindingOptions & {
  readonly firstSeen?: number | null;
  readonly lastSeenMs?: number;
  /** Laid over what the mapping stores, such as `{ state: "gone" }`. */
  readonly metadata?: Record<string, unknown>;
  /** When the sync wrote it. */
  readonly syncedAt?: number;
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** Stores the threat with number `n`, or stores it again. */
export function putThreat(db: Database, n: number, nowMs: number, o: ThreatOptions = {}): string {
  const { firstSeen = nowMs - 3_600_000, lastSeenMs = nowMs - 600_000 } = o;
  const raw = finding({
    ...o,
    id: findingId(n),
    lastSeen: iso(lastSeenMs),
    service: { EventFirstSeen: firstSeen === null ? undefined : iso(firstSeen), ...o.service },
  });
  const mapped = mapThreat(raw, { detectorId: DETECTOR, nowMs });
  if (mapped === null || mapped === "sample") throw new Error("not a finding");
  const { row } = mapped;
  const metadata = { ...row.metadata, baseline: false, ...o.metadata };
  upsertIndexedItem(db, { ...row, syncedAt: o.syncedAt ?? nowMs, metadata });
  return threatItemId(n);
}

export function setState(db: Database, n: number, state: string, nowMs: number): void {
  const closed = state === "open" ? null : nowMs;
  dbRun(
    db,
    "UPDATE item SET synced_at = ?, metadata = json_set(metadata, '$.state', ?, '$.closed_at_ms', ?) WHERE id = ?",
    [nowMs, state, closed, threatItemId(n)],
  );
}
