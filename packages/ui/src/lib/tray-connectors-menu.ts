import type { ConnectorStatus } from "../ipc/types";
import type { ConnectorsMenuEntry } from "../store/slices/tray";

/** The most connectors the tray's submenu lists; "All connectors…" (added by the shell) opens the rest. */
export const TRAY_CONNECTORS_MAX = 15;

function attentionRank(h: ConnectorStatus["health"]): number {
  if (h === "error" || h === "unauthenticated") return 0;
  if (h === "degraded" || h === "rate_limited") return 1;
  return 2;
}

/**
 * The tray's Connectors submenu: the connectors the owner set up (never `not_configured`; a
 * disabled one only while it needs attention), those needing attention first, then by name, at
 * most `TRAY_CONNECTORS_MAX`. The 2026-12-12 Windows smoke pass found the submenu listing all
 * ~120 known connectors; on 12.7.3 a paused connector with a broken token was counted in the
 * tooltip's "4 connectors need attention" but missing from the menu.
 */
export function trayConnectorsMenu(
  connectors: ReadonlyArray<ConnectorStatus>,
): ConnectorsMenuEntry[] {
  return connectors
    .filter(
      (c) => c.health !== "not_configured" && (c.enabled !== false || attentionRank(c.health) < 2),
    )
    .sort(
      (a, b) => attentionRank(a.health) - attentionRank(b.health) || a.name.localeCompare(b.name),
    )
    .slice(0, TRAY_CONNECTORS_MAX)
    .map((c) => ({ name: c.name, health: c.health }));
}
