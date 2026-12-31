/**
 * Which services a newly stored credential covers, and what happens to them: the children that read
 * the old value are retired, the runs that still use it are marked, and the connectors that were
 * waiting for it run again.
 */

import {
  type GoogleConnectorOAuthServiceId,
  resolveGoogleOAuthVaultKey,
} from "../../auth/google-access-token.ts";
import {
  CONNECTOR_SERVICE_IDS,
  type ConnectorServiceId,
  credentialsReusedFrom,
  GOOGLE_CONNECTOR_SERVICES,
} from "../../connectors/connector-catalog.ts";
import { sharedOAuthKey } from "../../connectors/connector-vault.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import {
  type MicrosoftConnectorServiceId,
  resolveMicrosoftKey,
} from "../../connectors/oauth-service-sign-in.ts";
import { noteSignInChanged } from "../../connectors/sign-in-generation.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { connectorsForVaultKeys } from "../../vault/vault-key-classes.ts";
import { ownOnlyOAuthSaveKey } from "./oauth-token-keys.ts";

const GOOGLE_SHARED_KEY = sharedOAuthKey("google");
const MICROSOFT_SHARED_KEY = sharedOAuthKey("microsoft");

/** `ids`, and the services with no credential of their own that sync with one of theirs. */
function withCompanions(ids: readonly string[]): string[] {
  const companions = CONNECTOR_SERVICE_IDS.filter((s) => {
    const owner = credentialsReusedFrom(s);
    return owner !== undefined && ids.includes(owner);
  });
  return [...new Set([...ids, ...companions])];
}

/** Per shared key: whether the connector signs in through it. */
const SHARED_KEY_READERS: Readonly<
  Record<string, (vault: NimbusVault, service: ConnectorServiceId) => Promise<boolean>>
> = {
  [GOOGLE_SHARED_KEY]: async (vault, s) =>
    (await resolveGoogleOAuthVaultKey(vault, s as GoogleConnectorOAuthServiceId)) ===
    GOOGLE_SHARED_KEY,
  [MICROSOFT_SHARED_KEY]: async (vault, s) =>
    (await resolveMicrosoftKey(vault, s as MicrosoftConnectorServiceId)) === MICROSOFT_SHARED_KEY,
};

/**
 * The services that sync with `key`. Under the shared Google key only those whose token lookup ends
 * there: never one with a key of its own, never Calendar. The same under Microsoft's.
 */
export async function vaultKeyServices(vault: NimbusVault, key: string): Promise<string[]> {
  const services = withCompanions(connectorsForVaultKeys([key]));
  const reads = SHARED_KEY_READERS[key];
  if (reads === undefined) return services;
  const uses = await Promise.all(services.map((s) => reads(vault, s as ConnectorServiceId)));
  return services.filter((_, i) => uses[i] === true);
}

/** The shared key a sign-in to `id` writes, or `undefined` when it writes none. */
function sharedKeyWrittenBy(id: ConnectorServiceId): string | undefined {
  return GOOGLE_CONNECTOR_SERVICES.has(id) && ownOnlyOAuthSaveKey(id, "google") === undefined
    ? GOOGLE_SHARED_KEY
    : undefined;
}

/** Every service whose credential a sign-in to `id` replaced. */
export async function signInServices(
  vault: NimbusVault,
  id: ConnectorServiceId,
): Promise<string[]> {
  const shared = sharedKeyWrittenBy(id);
  const siblings = shared === undefined ? [] : await vaultKeyServices(vault, shared);
  return withCompanions([...new Set([id, ...siblings])]);
}

/**
 * Retires the children that read one of these services' credentials when they were spawned: after a
 * new credential, and after a removed one. An action the owner is being asked about is then refused.
 */
export function retireChildrenFor(
  mesh: LazyConnectorMesh | undefined,
  serviceIds: readonly string[],
): void {
  noteSignInChanged(serviceIds);
  mesh?.restartServices(serviceIds);
}

/** Marks the runs still using the old credential, then restarts what waited for the new one. */
export function restartSyncs(
  localIndex: LocalIndex,
  scheduler: SyncScheduler | undefined,
  serviceIds: readonly string[],
): string[] {
  scheduler?.credentialReplaced(serviceIds);
  return localIndex.restartAfterSignIn(serviceIds, Date.now());
}
