import type { Database } from "bun:sqlite";

import { type ConnectorHealthSnapshot, transitionHealth } from "../connectors/health.ts";
import type { UnreadableVaultLedger } from "../vault/unreadable-ledger.ts";
import { isConnectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";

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
