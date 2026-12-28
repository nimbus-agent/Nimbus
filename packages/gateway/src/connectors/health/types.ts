// The connector health states, the snapshot a reader gets and the events that move between them.

import type { CredentialUnreadableDetail } from "../../sync/types.ts";

export type ConnectorHealthState =
  | "healthy"
  /**
   * Never set up — no credential the manifest names has ever been stored, so nothing this
   * connector could report would be about a real conversation with a service.
   *
   * Deliberately NOT folded into `unauthenticated`. That state means a credential was presented
   * and REJECTED, and its remedy is `nimbus connector auth <service>`; this one means there was
   * never a credential, and its remedy may be "you do not use this service". Conflating the two
   * is what made F11 take an hour: gmail was reported broken while its own credential was fine.
   */
  | "not_configured"
  | "degraded"
  | "error"
  | "rate_limited"
  | "unauthenticated"
  | "paused";

export interface ConnectorHealthSnapshot {
  connectorId: string;
  state: ConnectorHealthState;
  retryAfter?: Date;
  backoffUntil?: Date;
  backoffAttempt: number;
  lastError?: string;
  lastSuccessfulSync?: Date;
  lastSyncAttempt?: Date;
}

export type HealthEvent =
  | { type: "sync_success" }
  /**
   * No credential for this connector has ever been stored. Sets `sync_state.configured = 0`
   * and leaves `health_state` alone: the two answer different questions, and the last real
   * attempt's outcome does not stop being true because the credential was later removed.
   */
  | { type: "not_configured" }
  /** A credential IS present — clears the flag above. */
  | { type: "configured" }
  | { type: "rate_limited"; retryAfter: Date; reason?: string }
  | { type: "unauthenticated"; credentialUnreadable?: CredentialUnreadableDetail | undefined }
  /** `retryAt`: the next run's time, when the caller does not use the exponential backoff. */
  | { type: "transient_error"; error: string; attempt: number; retryAt?: Date }
  | { type: "persistent_error"; error: string }
  | { type: "paused"; reason?: string }
  | { type: "resumed" }
  | { type: "reauthenticated" }
  | { type: "skipped_offline" };
