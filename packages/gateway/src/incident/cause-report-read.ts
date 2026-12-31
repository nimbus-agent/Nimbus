/** Reads the closed incidents of a period for the report on causes. Local and read only; security threats are not read. */

import type { Database } from "bun:sqlite";
import type { ServiceConfig } from "../metrics/dora-config.ts";
import { type FindReverts, revertsRead } from "./candidate-undone.ts";
import {
  type CauseCase,
  causeReport,
  type TruthCount,
  type TruthKind,
  truthOf,
} from "./cause-report.ts";
import type { IncidentRecordV1 } from "./incident-record-types.ts";
import { getById } from "./incident-store.ts";
import { OUTAGE_RECORDS } from "./outage-records.ts";
import { recordCandidates } from "./record-candidates.ts";

const RECORDS_MAX = 2_000;
/** Others wait for the same thread. */
const AT_A_TIME_MS = 20;
const DAY_MS = 86_400_000;
/** A listed deployment started before its alert, never as long as this before it. */
const LONGEST_WINDOW_MS = 7 * DAY_MS;

export type CauseReport = {
  /** The period holds more closed records than were read. */
  readonly truncated: boolean;
  readonly closed: number;
  /** The stored record could not be read. */
  readonly notRead: number;
  /** No deployment is listed for it. */
  readonly withoutCandidates: number;
  /** An older record whose service could not be read from the settings. */
  readonly unavailable: number;
  /** An older record whose list was worked out now. */
  readonly workedOutNow: number;
  readonly byTruth: Readonly<Record<TruthKind, TruthCount>>;
};

export type CauseReportInput = {
  readonly sinceDays: number;
  readonly nowMs: number;
  /** Null when the settings cannot be read. */
  readonly configs: ReadonlyMap<string, ServiceConfig> | null;
};

type Read = CauseCase | "notRead" | "withoutCandidates" | "unavailable";

function readCase(
  db: Database,
  recordId: string,
  configs: CauseReportInput["configs"],
  reverts: FindReverts,
): Read {
  try {
    const record = JSON.parse(getById(db, recordId)?.record_json ?? "") as IncidentRecordV1;
    const read = recordCandidates(db, record, configs, reverts);
    if (read === null) return "withoutCandidates";
    if (read.status === "unavailable") return "unavailable";
    if (read.list.items.length === 0) return "withoutCandidates";
    return {
      origin: read.status,
      candidates: read.list.items,
      truth: truthOf(read, record.trigger.closed.ms),
    };
  } catch {
    return "notRead";
  }
}

export async function readCauseReport(
  db: Database,
  { sinceDays, nowMs, configs }: CauseReportInput,
): Promise<CauseReport> {
  const fromMs = nowMs - sinceDays * DAY_MS;
  const found = db
    .query(
      `SELECT id FROM ${OUTAGE_RECORDS} WHERE status = 'closed' AND opened_at_ms >= ?
        ORDER BY opened_at_ms DESC, id LIMIT ?`,
    )
    .all(fromMs, RECORDS_MAX + 1) as { id: string }[];
  const ids = found.slice(0, RECORDS_MAX).map((r) => r.id);
  const cases: CauseCase[] = [];
  const left = { notRead: 0, withoutCandidates: 0, unavailable: 0 };
  const reverts = revertsRead(db, fromMs - LONGEST_WINDOW_MS);
  let since = performance.now();
  for (const id of ids) {
    if (performance.now() - since > AT_A_TIME_MS) {
      await Bun.sleep(0);
      since = performance.now();
    }
    const read = readCase(db, id, configs, reverts);
    if (typeof read === "string") left[read] += 1;
    else cases.push(read);
  }
  return {
    truncated: found.length > RECORDS_MAX,
    closed: ids.length,
    ...left,
    workedOutNow: cases.filter((c) => c.origin === "worked_out_now").length,
    byTruth: causeReport(cases),
  };
}
