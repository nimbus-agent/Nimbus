import { clampSyncTitle } from "../sync/pass-cursor-sync-result.ts";
import { normalizeDataModelKey } from "./data-model-key.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export type MonteCarloMappedRow = MappedRow<"montecarlo", "data_quality_test">;

export interface MonteCarloMappingContext {
  readonly syncedAt: number;
}

/**
 * Monte Carlo's incident page. The API carries no web link, so it is built from the incident id on the
 * one documented UI host: the webhook payload's `url` is `https://getmontecarlo.com/alerts/<alert_id>`
 * (docs.getmontecarlo.com/docs/webhooks; v0.2 renames `alert_id` to `incident_id`), and the Alerts data
 * export's `ALERT_URL` has the same shape (docs.getmontecarlo.com/docs/data-exports).
 */
export const MONTE_CARLO_ALERT_PAGE_BASE = "https://getmontecarlo.com/alerts/";

const INCIDENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The incident's page URL, or null when the id is not a UUID: a UUID is the documented id shape (the
 * write tools pass the same id as `UUID!`), and nothing else ever reaches a stored URL. Lower-cased
 * because Monte Carlo renders lower-case ids and the resolve key does not fold path case.
 */
export function monteCarloIncidentPageUrl(incidentId: string): string | null {
  return INCIDENT_UUID.test(incidentId)
    ? `${MONTE_CARLO_ALERT_PAGE_BASE}${incidentId.toLowerCase()}`
    : null;
}

/**
 * Pure mapper: one Monte Carlo incident raw object → a `data_quality_test`
 * IndexedItem. The `monitoredDataModelKeys` metadata field carries the
 * normalized table key so the graph populator auto-emits a
 * `data_quality_test --monitors--> data_model` edge.
 *
 * Returns null when the required `incidentId` field is missing.
 */
export function mapMonteCarloIncidentToItem(
  raw: unknown,
  ctx: MonteCarloMappingContext,
): MonteCarloMappedRow | null {
  const r = asRecord(raw);
  if (r === undefined) return null;

  const incidentId = stringField(r, "incidentId");
  if (incidentId === undefined || incidentId === "") return null;

  const monitoredTable = stringField(r, "monitoredTable") ?? null;
  const status = stringField(r, "status") ?? null;
  const severity = stringField(r, "severity") ?? null;
  const firstSeenAt = stringField(r, "firstSeenAt") ?? null;

  const normalizedKey = monitoredTable === null ? null : normalizeDataModelKey(monitoredTable);
  const monitoredDataModelKeys: string[] = normalizedKey === null ? [] : [normalizedKey];

  const statusSuffix = status === null ? "" : ` [${status}]`;
  const title = clampSyncTitle(`Monte Carlo incident ${incidentId}${statusSuffix}`);
  const bodyPreview = clampSyncTitle(
    `Incident ${incidentId}` +
      (severity === null ? "" : ` · severity=${severity}`) +
      (monitoredTable === null ? "" : ` · table=${monitoredTable}`),
  );

  const pageUrl = monteCarloIncidentPageUrl(incidentId);

  const parsedAt = firstSeenAt === null ? Number.NaN : Date.parse(firstSeenAt);
  const modifiedAt = Number.isNaN(parsedAt) ? ctx.syncedAt : parsedAt;

  return {
    service: "montecarlo",
    type: "data_quality_test",
    externalId: `montecarlo:${incidentId}`,
    title,
    bodyPreview,
    url: pageUrl,
    canonicalUrl: pageUrl,
    modifiedAt,
    metadata: {
      monitoredDataModelKeys,
      status,
      severity,
      firstSeenAt,
    },
    syncedAt: ctx.syncedAt,
  };
}
