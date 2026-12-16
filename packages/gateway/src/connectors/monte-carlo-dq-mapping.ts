import { clampSyncTitle } from "../sync/pass-cursor-sync-result.ts";
import { normalizeDataModelKey } from "./data-model-key.ts";
import type { MappedRow } from "./mapped-row.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export type MonteCarloMappedRow = MappedRow<"montecarlo", "data_quality_test">;

export interface MonteCarloMappingContext {
  readonly syncedAt: number;
}

/**
 * Monte Carlo's incident page, `https://getmontecarlo.com/alerts/<alert uuid>`: the webhook payload's
 * `url` has this shape (docs.getmontecarlo.com/docs/webhooks, with `?utm_source=webhook`), and so does
 * the Alerts data export's `ALERT_URL` (docs.getmontecarlo.com/docs/data-exports). The connector's
 * `getAlerts` list passes `Alert.url` through, but the API documents it only as "URL of the alert"
 * (nullable, no format promise), so it is checked against this shape and the incident id
 * ({@link checkedMonteCarloAlertUrl}) and the page is otherwise built from the id.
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

const MONTE_CARLO_UI_HOST = "getmontecarlo.com";
const ALERT_PATH = /^\/alerts\/([^/]+)\/?$/;

/**
 * The connector's alert `url` reduced to the bare page, or null unless it is exactly
 * `https://getmontecarlo.com/alerts/<uuid>` (optional trailing slash; query and fragment dropped) and
 * its UUID names the same incident as `incidentId`. The result is the string
 * {@link monteCarloIncidentPageUrl} builds, so a page and its resolve key never depend on which
 * source supplied it; the check is that the provider's own link agrees before anything is stored.
 */
export function checkedMonteCarloAlertUrl(url: string | null, incidentId: string): string | null {
  if (url === null || !URL.canParse(url)) return null;
  const u = new URL(url);
  if (u.protocol !== "https:" || u.host !== MONTE_CARLO_UI_HOST) return null;
  if (u.username !== "" || u.password !== "") return null;
  const id = ALERT_PATH.exec(u.pathname)?.[1];
  if (id === undefined) return null;
  if (id.toLowerCase() !== incidentId.toLowerCase()) return null;
  return monteCarloIncidentPageUrl(id);
}

/**
 * Pure mapper: one Monte Carlo incident raw object → a `data_quality_test`
 * IndexedItem. The `monitoredDataModelKeys` metadata field carries the
 * normalized table key so the graph populator auto-emits a
 * `data_quality_test --monitors--> data_model` edge.
 *
 * Returns null when the required `incidentId` field is missing. The page URL prefers the connector's
 * `url` when it passes {@link checkedMonteCarloAlertUrl}, else is built from `incidentId`.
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

  const pageUrl =
    checkedMonteCarloAlertUrl(stringField(r, "url") ?? null, incidentId) ??
    monteCarloIncidentPageUrl(incidentId);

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
