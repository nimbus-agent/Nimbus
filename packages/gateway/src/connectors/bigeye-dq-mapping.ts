import { clampSyncTitle } from "../sync/pass-cursor-sync-result.ts";
import { normalizeDataModelKey } from "./data-model-key.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export type BigeyeMappedRow = MappedRow<"bigeye", "data_quality_test">;

export interface BigeyeMappingContext {
  readonly syncedAt: number;
}

/**
 * Pure mapper: one Bigeye issue raw object → a `data_quality_test` IndexedItem.
 * The `monitoredDataModelKeys` metadata field carries the normalized table key
 * so the graph populator auto-emits a `data_quality_test --monitors--> data_model`
 * edge.
 *
 * Returns null when the required `issueId` field is missing.
 */
export function mapBigeyeIssueToItem(
  raw: unknown,
  ctx: BigeyeMappingContext,
): BigeyeMappedRow | null {
  const r = asRecord(raw);
  if (r === undefined) return null;

  const issueId = stringField(r, "issueId");
  if (issueId === undefined || issueId === "") return null;

  const monitoredTable = stringField(r, "monitoredTable") ?? null;
  const slaStatus = stringField(r, "slaStatus") ?? null;
  const anomaly = stringField(r, "anomaly") ?? null;
  // The connector's issue list carries `status` (e.g. ISSUE_STATUS_NEW) and leaves slaStatus/anomaly
  // null, so the title falls back to it; slaStatus still wins when a reply carries one.
  const status = stringField(r, "status") ?? null;
  let shownStatus: string | null = null;
  if (slaStatus !== null) {
    shownStatus = `slaStatus=${slaStatus}`;
  } else if (status !== null) {
    shownStatus = `status=${status}`;
  }
  const suffixStatus = slaStatus ?? status;

  const normalizedKey = monitoredTable === null ? null : normalizeDataModelKey(monitoredTable);
  const monitoredDataModelKeys: string[] = normalizedKey === null ? [] : [normalizedKey];

  const statusSuffix = suffixStatus === null ? "" : ` [${suffixStatus}]`;
  const title = clampSyncTitle(`Bigeye issue ${issueId}${statusSuffix}`);
  const bodyPreview = clampSyncTitle(
    `Issue ${issueId}` +
      (shownStatus === null ? "" : ` · ${shownStatus}`) +
      (monitoredTable === null ? "" : ` · table=${monitoredTable}`),
  );

  return {
    service: "bigeye",
    type: "data_quality_test",
    externalId: `bigeye:${issueId}`,
    title,
    bodyPreview,
    url: null,
    canonicalUrl: null,
    modifiedAt: ctx.syncedAt,
    metadata: {
      monitoredDataModelKeys,
      slaStatus,
      anomaly,
    },
    syncedAt: ctx.syncedAt,
  };
}
