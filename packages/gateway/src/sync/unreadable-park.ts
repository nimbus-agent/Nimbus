import type { Database } from "bun:sqlite";

import { type ConnectorHealthSnapshot, transitionHealth } from "../connectors/health.ts";
import type { UnreadableVaultLedger } from "../vault/unreadable-ledger.ts";
import { authTargetFor } from "../vault/vault-key-classes.ts";
import { isConnectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import { CredentialUnreadableError } from "./configured-probe.ts";

/**
 * The recovery retry: a connector parked `unauthenticated` with M4 (its credential was unreadable)
 * whose keys this run's ledger no longer holds — the owner stored a new credential, or a restart's
 * boot sweep found it readable — is moved back to healthy (`reauthenticated`) so scheduled
 * dispatch runs it again. A sign-in stores the credential but does not clear this state itself.
 * Returns whether it lifted the park. An ordinary 401 park (no M4 text), a pause and a rate limit
 * are never touched. Safe if the credential is still unreadable: the next run's
 * `probeConnectorConfigured` re-parks it before any egress row or `sync()`.
 */
export function liftUnreadablePark(
  db: Database,
  health: ConnectorHealthSnapshot,
  serviceId: string,
  ledger: UnreadableVaultLedger | undefined,
): boolean {
  if (health.state !== "unauthenticated" || !isConnectorUnreadableDetail(health.lastError)) {
    return false;
  }
  if (ledger?.connectors().includes(serviceId) === true) return false;
  transitionHealth(db, serviceId, { type: "reauthenticated" });
  return true;
}

/**
 * The OS notification for a run stopped by an `UnauthenticatedError`: its title and body. The
 * command names the connector's own sign-in, except for an unreadable credential, where it names
 * the service that owns the credential (`authTargetFor`: athena → aws), as M4 does; the
 * connector stays named first.
 */
export function lostAuthNotification(serviceId: string, err: unknown): [string, string] {
  const target = err instanceof CredentialUnreadableError ? authTargetFor(serviceId) : serviceId;
  return [
    "Nimbus connector lost authentication",
    `${serviceId} connector lost authentication. Run: nimbus connector auth ${target}`,
  ];
}
