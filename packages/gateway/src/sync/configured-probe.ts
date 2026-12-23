import type { HealthEvent } from "../connectors/health.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  authTargetFor,
  credentialRecoveryCommand,
  recoveryCommandFor,
} from "../vault/vault-key-classes.ts";
import { connectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import { isConnectorConfigured } from "./connector-configured.ts";
import {
  type CredentialUnreadableDetail,
  type SyncRuntimeContext,
  UnauthenticatedError,
} from "./types.ts";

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
  const holdsNothing = inner.holdsNothing?.bind(inner);
  if (holdsNothing !== undefined) vault.holdsNothing = (key) => holdsNothing(key);
  return vault;
}

/**
 * The connector's credential exists but this build cannot read it (macOS Vault recovery). The
 * ONLY producer of a `CredentialUnreadableDetail` (the M4 text), so the only way an
 * `unauthenticated` health event can also set `configured = 1`. Constructed only in this file.
 */
export class CredentialUnreadableError extends UnauthenticatedError {
  readonly detail: CredentialUnreadableDetail;
  /** The command that stores the credential again (`recoveryCommandFor`). */
  readonly command: string;
  /** `keys`: the unreadable keys the connector's probe read (names only). */
  constructor(serviceId: string, keys: readonly string[] = []) {
    const m4 = connectorUnreadableDetail(
      authTargetFor(serviceId),
      credentialRecoveryCommand(serviceId, keys),
    );
    super(m4);
    this.name = "CredentialUnreadableError";
    this.detail = m4 as CredentialUnreadableDetail;
    this.command = recoveryCommandFor(serviceId, keys);
  }
}

/** The health event for an `UnauthenticatedError`: the M4 detail only for an unreadable credential. */
export function unauthenticatedHealthEvent(err: UnauthenticatedError): HealthEvent {
  return err instanceof CredentialUnreadableError
    ? { type: "unauthenticated", credentialUnreadable: err.detail }
    : { type: "unauthenticated" };
}

/**
 * The scheduler's configured-ness gate, with macOS Vault recovery folded in. Runs
 * `isConnectorConfigured` over a pass-through vault that records every key whose `get` came back
 * `null`. When the answer is `false` and any of those keys is one the recovering vault could not
 * read (the ledger), the credential exists but this build cannot open it: the connector is marked
 * in the ledger and the run stops with `CredentialUnreadableError` carrying the M4 detail. The
 * caller throws that before the egress row and before `sync()`, so nothing is recorded as outbound
 * and the connector is never reported `not_configured`. The boot sweep
 * (`platform/assemble/vault-recovery-boot.ts`) runs the same rule, so both agree on which
 * connectors are parked.
 *
 * Detection is by the keys the connector's OWN probe read, so a connector that reuses another
 * service's keys (athena through `aws.*`) is classified the same way. Any other `false` is
 * returned unchanged. Vault reads only: no network and no spawned process.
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
  throw new CredentialUnreadableError(serviceId, unreadable);
}
