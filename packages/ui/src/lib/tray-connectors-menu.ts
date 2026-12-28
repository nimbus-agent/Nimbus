import type { ConnectorStatus } from "../ipc/types";
import { byDisplayName } from "./catalog-names";

/** One line of the tray's Connectors submenu, as the shell's `set_connectors_menu` reads it. */
export interface ConnectorsMenuEntry {
  /** The gateway's id: the shell sends it back when the line is clicked. */
  readonly name: string;
  /** What the line shows. */
  readonly label: string;
  readonly health: ConnectorStatus["health"];
}

/** The most connectors the tray's submenu lists; "All connectors…" (added by the shell) opens the rest. */
export const TRAY_CONNECTORS_MAX = 15;

function attentionRank(h: ConnectorStatus["health"]): number {
  if (h === "error" || h === "unauthenticated") return 0;
  if (h === "degraded" || h === "rate_limited") return 1;
  return 2;
}

/**
 * The tray's Connectors submenu: the connectors the owner set up (never `not_configured`; a
 * disabled one only while it needs attention), those needing attention first, then by display name,
 * at most `TRAY_CONNECTORS_MAX`. The 2026-12-12 Windows smoke pass found the submenu listing all
 * ~120 known connectors; on 12.7.3 a paused connector with a broken token was counted in the
 * tooltip's "4 connectors need attention" but missing from the menu.
 */
export function trayConnectorsMenu(
  connectors: ReadonlyArray<ConnectorStatus>,
  names: ReadonlyMap<string, string>,
): ConnectorsMenuEntry[] {
  const listed = connectors.filter(
    (c) => c.health !== "not_configured" && (c.enabled !== false || attentionRank(c.health) < 2),
  );
  return byDisplayName(listed, (c) => c.name, names)
    .sort((a, b) => attentionRank(a.row.health) - attentionRank(b.row.health))
    .slice(0, TRAY_CONNECTORS_MAX)
    .map(({ row, name }) => ({ name: row.name, label: name, health: row.health }));
}
