/**
 * First-party connectors Nimbus no longer runs. A retired id STAYS a catalog id, so `remove`,
 * `data delete`, panic and redaction keep working on what an install still holds; it is not
 * bundled, registered, listed, signed in or synced. Separate from `UNBUNDLED_CONNECTOR_IDS`: an
 * unbundled connector must still be exported by the connectors package, a retired one will not be.
 */
import { type ConnectorServiceId, GOOGLE_CONNECTOR_SERVICES } from "./connector-catalog.ts";

export const RETIRED_CONNECTOR_IDS = [
  "google_photos",
] as const satisfies readonly ConnectorServiceId[];

export type RetiredConnectorId = (typeof RETIRED_CONNECTOR_IDS)[number];

const RETIRED: ReadonlySet<string> = new Set(RETIRED_CONNECTOR_IDS);

export function isRetiredConnector(id: string): boolean {
  return RETIRED.has(id);
}

/** A Vault key that belongs to a retired connector alone (`google_photos.oauth`). */
export function isRetiredConnectorVaultKey(key: string): boolean {
  return RETIRED_CONNECTOR_IDS.some((id) => key.startsWith(`${id}.`));
}

/** The pause reason, and the answer to `auth`, `sync`, `resume` and enable. */
export const RETIRED_CONNECTOR_REASON: Readonly<Record<RetiredConnectorId, string>> = {
  google_photos:
    "Google Photos was retired: Google no longer lets an app read your library. What was already indexed stays. `nimbus connector remove google_photos` deletes it.",
};

/** The reason `id` is retired, or `undefined` for a live id. */
export function retiredConnectorReason(id: string): string | undefined {
  return isRetiredConnector(id) ? RETIRED_CONNECTOR_REASON[id as RetiredConnectorId] : undefined;
}

/** The Google services that still run. */
export const LIVE_GOOGLE_CONNECTOR_SERVICES: ReadonlySet<string> = new Set(
  [...GOOGLE_CONNECTOR_SERVICES].filter((id) => !RETIRED.has(id)),
);
