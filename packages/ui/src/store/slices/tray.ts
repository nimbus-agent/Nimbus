import type { StateCreator } from "zustand";
import type { ConnectorStatus } from "../../ipc/types";

export type TrayIconState = "normal" | "amber" | "red";

export interface TraySlice {
  readonly aggregateHealth: TrayIconState;
  /** Connectors behind a red icon (`error`/`unauthenticated`) and an amber one; the tray tooltip names them. */
  readonly redConnectors: number;
  readonly amberConnectors: number;
  readonly pendingHitl: number;
  setAggregateHealth: (icon: TrayIconState) => void;
  setPendingHitl: (n: number) => void;
  recomputeAggregate: (connectors: ConnectorStatus[]) => void;
}

export const createTraySlice: StateCreator<TraySlice, [], [], TraySlice> = (set) => ({
  aggregateHealth: "normal",
  redConnectors: 0,
  amberConnectors: 0,
  pendingHitl: 0,
  setAggregateHealth: (aggregateHealth) => set({ aggregateHealth }),
  setPendingHitl: (n) => set({ pendingHitl: Math.max(0, n) }),
  recomputeAggregate: (connectors) => {
    const red = connectors.filter(
      (c) => c.health === "error" || c.health === "unauthenticated",
    ).length;
    const amber = connectors.filter(
      (c) => c.health === "degraded" || c.health === "rate_limited",
    ).length;
    let aggregate: TrayIconState;
    if (red > 0) aggregate = "red";
    else if (amber > 0) aggregate = "amber";
    else aggregate = "normal";
    set({ aggregateHealth: aggregate, redConnectors: red, amberConnectors: amber });
  },
});
