import type { ConnectorHealth, ConnectorStatus } from "./types";

// The dashboard's own health vocabulary — the seven states `ConnectorTile`'s `dotColour` knows how
// to render, matching the gateway's `ConnectorHealthState` (`packages/gateway/src/connectors/health.ts`)
// exactly. A raw `healthState` string is checked against this allow-list before it is trusted as a
// `ConnectorHealth`.
const KNOWN_CONNECTOR_HEALTH: ReadonlySet<string> = new Set<ConnectorHealth>([
  "healthy",
  "degraded",
  "error",
  "rate_limited",
  "unauthenticated",
  "paused",
  "not_configured",
]);

function toConnectorHealth(healthState: unknown): ConnectorHealth {
  // `healthState` is optional on the wire (`SyncStatus.healthState?: string`, gateway
  // `sync/types.ts`) — absent for a connector `getConnectorHealth` has never classified yet.
  // ONLY that absent/unrecognised case falls back to "healthy": a connector nothing has flagged
  // should not render as degraded/error before anything has happened to earn that badge. A
  // recognised `"not_configured"` is NOT folded into that fallback — it is a real, distinct state
  // (`ConnectorTile` renders it with a muted dot and its own label), not the absence of one.
  return typeof healthState === "string" && KNOWN_CONNECTOR_HEALTH.has(healthState)
    ? (healthState as ConnectorHealth)
    : "healthy";
}

const KNOWN_DEPTHS: ReadonlySet<string> = new Set(["metadata_only", "summary", "full"]);

/**
 * Map ONE wire row to a `ConnectorStatus`, or `null` for a row that is not an object or has no
 * string `serviceId` — a tile cannot be named without one. Each optional field is copied only when
 * its wire type matches, so a malformed value is dropped rather than asserted.
 */
export function toConnectorStatus(entry: unknown): ConnectorStatus | null {
  if (entry === null || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;
  if (typeof rec["serviceId"] !== "string") return null;
  const status: ConnectorStatus = {
    name: rec["serviceId"],
    health: toConnectorHealth(rec["healthState"]),
  };
  // `SyncStatus.lastSyncAt` is epoch ms or null; the tile formats an ISO string.
  const lastSyncAt = rec["lastSyncAt"];
  if (typeof lastSyncAt === "number") {
    // A finite number outside the Date range (e.g. 1e20) is an Invalid Date, whose toISOString
    // throws and would fail the whole list: drop that one field instead.
    const at = new Date(lastSyncAt);
    if (!Number.isNaN(at.getTime())) status.lastSyncAt = at.toISOString();
  }
  if (typeof rec["lastError"] === "string") status.lastError = rec["lastError"];
  if (typeof rec["stoppedEarly"] === "string") status.stoppedEarly = rec["stoppedEarly"];
  if (typeof rec["itemCount"] === "number") status.itemCount = rec["itemCount"];
  if (typeof rec["intervalMs"] === "number") status.intervalMs = rec["intervalMs"];
  if (typeof rec["depth"] === "string" && KNOWN_DEPTHS.has(rec["depth"])) {
    status.depth = rec["depth"] as "metadata_only" | "summary" | "full";
  }
  if (typeof rec["enabled"] === "boolean") status.enabled = rec["enabled"];
  return status;
}

/**
 * `connector.listStatus` returns the gateway's `SyncStatus` (`packages/gateway/src/sync/types.ts`)
 * — `{ serviceId, healthState, lastError, itemCount, intervalMs, depth, enabled, ... }` — not this
 * package's `ConnectorStatus` (`{ name, health, ... }`). The old code asserted the RPC result WAS a
 * `ConnectorStatus[]` via the `useIpcQuery` generic and handed it straight to `setConnectors`,
 * which left every row's `name`/`health` `undefined` and made `patchConnector`'s `x.name === name`
 * match nothing. Map field-by-field instead (`toConnectorStatus`), and drop a row with no string
 * `serviceId` rather than producing a tile with no name.
 */
export function toConnectorStatuses(raw: unknown): ConnectorStatus[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectorStatus[] = [];
  for (const entry of raw) {
    const status = toConnectorStatus(entry);
    if (status !== null) out.push(status);
  }
  return out;
}
