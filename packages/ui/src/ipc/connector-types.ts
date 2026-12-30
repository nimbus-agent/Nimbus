/** Connector status, health and config, as the gateway replies them. */

/** The slice of `diag.snapshot` the renderer reads; counts via `diagItemCount` / `diagConnectorCount`. */
export interface DiagSnapshot {
  readonly index?: { readonly totalItems?: number };
  readonly connectorHealth?: ReadonlyArray<{
    readonly connectorId?: string;
    readonly state?: ConnectorHealth;
  }>;
}

export type ConnectorHealth =
  | "healthy"
  | "degraded"
  | "error"
  | "rate_limited"
  | "unauthenticated"
  | "paused"
  | "not_configured";

export interface ConnectorSummary {
  readonly name: string;
  readonly state: ConnectorHealth;
}

export type ConnectorStatus = {
  name: string;
  health: ConnectorHealth;
  lastSyncAt?: string;
  // `| undefined`, not just `?:` — `ConnectorGrid`'s `onHealth` needs to explicitly CLEAR a stale
  // reason on a `degraded -> healthy` recovery, which under `exactOptionalPropertyTypes` requires
  // the property's own type to admit `undefined`, not merely allow omission.
  degradationReason?: string | undefined;
  lastError?: string;
  /** Why the last sync did not read everything; absent when it did. */
  stoppedEarly?: string;
  itemCount?: number;
  intervalMs?: number;
  depth?: "metadata_only" | "summary" | "full";
  enabled?: boolean;
};

export interface ConnectorConfigPatch {
  readonly intervalMs?: number;
  readonly depth?: "metadata_only" | "summary" | "full";
  readonly enabled?: boolean;
}

export interface ConnectorConfigChangedPayload {
  readonly service: string;
  readonly intervalMs: number;
  readonly depth: "metadata_only" | "summary" | "full";
  readonly enabled: boolean;
}

export interface DiagVersionResult {
  readonly version: string;
}
