import type { StateCreator } from "zustand";
import type { ConnectorHealth } from "../../ipc/types";

export interface PersistedConnectorRow {
  readonly service: string;
  readonly intervalMs: number;
  readonly depth: "metadata_only" | "summary" | "full";
  readonly enabled: boolean;
  readonly health: ConnectorHealth;
}

/** A sign-in that waits for an answer from the browser. */
export interface BrowserSignIn {
  readonly service: string;
  readonly displayName: string;
  /** Stop waiting for it here. */
  readonly stop: () => void;
}

export interface ConnectorsSlice {
  readonly connectorsList: ReadonlyArray<PersistedConnectorRow>;
  readonly perServiceInFlight: Readonly<Record<string, boolean>>;
  readonly highlightService: string | null;
  /** Not kept over a restart. */
  readonly browserSignIn: BrowserSignIn | null;
  setConnectorsList: (list: ReadonlyArray<PersistedConnectorRow>) => void;
  setConnectorInFlight: (service: string, inFlight: boolean) => void;
  setHighlightService: (service: string | null) => void;
  setBrowserSignIn: (signIn: BrowserSignIn | null) => void;
  patchConnectorRow: (service: string, patch: Partial<PersistedConnectorRow>) => void;
}

export const createConnectorsSlice: StateCreator<ConnectorsSlice, [], [], ConnectorsSlice> = (
  set,
) => ({
  connectorsList: [],
  perServiceInFlight: {},
  highlightService: null,
  browserSignIn: null,
  setConnectorsList: (list) => set({ connectorsList: list }),
  setConnectorInFlight: (service, inFlight) =>
    set((s) => ({
      perServiceInFlight: { ...s.perServiceInFlight, [service]: inFlight },
    })),
  setHighlightService: (service) => set({ highlightService: service }),
  setBrowserSignIn: (signIn) => set({ browserSignIn: signIn }),
  patchConnectorRow: (service, patch) =>
    set((s) => ({
      connectorsList: s.connectorsList.map((r) => (r.service === service ? { ...r, ...patch } : r)),
    })),
});
