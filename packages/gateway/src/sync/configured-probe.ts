import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { connectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import { isConnectorConfigured } from "./connector-configured.ts";
import { type SyncRuntimeContext, UnauthenticatedError } from "./types.ts";

/** A pass-through vault that appends every key whose `get` returned `null` to `absent`. */
export function recordingVault(inner: NimbusVault, absent: string[]): NimbusVault {
  const vault: NimbusVault = {
    get: async (key) => {
      const value = await inner.get(key);
      if (value === null) absent.push(key);
      return value;
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    listKeys: (prefix) => inner.listKeys(prefix),
  };
  const probe = inner.probeReadable?.bind(inner);
  if (probe !== undefined) vault.probeReadable = (key) => probe(key);
  return vault;
}

/**
 * The scheduler's configured-ness gate, with macOS Vault recovery folded in. Runs
 * `isConnectorConfigured` over a pass-through vault that records every key whose `get` came back
 * `null`. When the answer is `false` and any of those keys is one the recovering vault could not
 * read (the ledger), the credential exists but this build cannot open it: the connector is marked
 * in the ledger and the run stops with `UnauthenticatedError` carrying the M4 detail. The caller
 * throws that before the egress row and before `sync()`, so nothing is recorded as outbound and
 * the connector is never reported `not_configured`.
 *
 * Detection is by the keys the connector's OWN probe read, so a connector that reuses another
 * service's keys (athena through `aws.*`) is classified the same way. Any other `false` is
 * returned unchanged.
 */
export async function probeConnectorConfigured(
  ctx: Pick<
    SyncRuntimeContext,
    "vault" | "extensionCredentialsFor" | "credentialFor" | "vaultLedger"
  >,
  serviceId: string,
): Promise<boolean> {
  const ledger = ctx.vaultLedger;
  const absent: string[] = [];
  const configured = await isConnectorConfigured(
    recordingVault(ctx.vault, absent),
    serviceId,
    ctx.extensionCredentialsFor,
    ctx.credentialFor,
  );
  if (configured || ledger === undefined) return configured;
  const unreadable = [...new Set(absent.filter((key) => ledger.has(key)))];
  if (unreadable.length === 0) return false;
  ledger.markConnector(serviceId, unreadable);
  const m4 = connectorUnreadableDetail(serviceId);
  throw new UnauthenticatedError(m4, { detail: m4 });
}
