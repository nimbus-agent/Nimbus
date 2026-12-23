import type { Database } from "bun:sqlite";

import { countItemsForAnyService } from "../sync/scheduler-store.ts";
import type { NimbusVault, VaultProbe } from "../vault/nimbus-vault.ts";
import {
  type ConnectorServiceId,
  GOOGLE_CONNECTOR_SERVICES,
  MICROSOFT_CONNECTOR_SERVICES,
} from "./connector-catalog.ts";
import type { CONNECTOR_VAULT_SECRET_KEYS } from "./connector-secrets-manifest.ts";

const GOOGLE_SERVICES = [...GOOGLE_CONNECTOR_SERVICES];
const MICROSOFT_SERVICES = [...MICROSOFT_CONNECTOR_SERVICES];

const GOOGLE_SERVICE_VAULT_KEYS: Partial<Record<ConnectorServiceId, string>> = {
  google_drive: "google_drive.oauth",
  gmail: "google_gmail.oauth",
  google_photos: "google_photos.oauth",
  google_meet: "google_meet.oauth",
  google_calendar: "google_calendar.oauth",
};

export const ALL_GOOGLE_OAUTH_VAULT_KEYS: readonly string[] = [
  "google.oauth",
  "google_drive.oauth",
  "google_gmail.oauth",
  "google_photos.oauth",
  "google_meet.oauth",
  "google_calendar.oauth",
];

const MICROSOFT_SERVICE_VAULT_KEYS: Partial<Record<ConnectorServiceId, string>> = {
  onedrive: "onedrive.oauth",
  outlook: "outlook.oauth",
  teams: "teams.oauth",
};

export function perServiceOAuthVaultKey(serviceId: ConnectorServiceId): string | undefined {
  return GOOGLE_SERVICE_VAULT_KEYS[serviceId] ?? MICROSOFT_SERVICE_VAULT_KEYS[serviceId];
}

export async function writePerServiceOAuthKey(
  vault: NimbusVault,
  serviceId: ConnectorServiceId,
  sharedKey: string,
): Promise<void> {
  const key = perServiceOAuthVaultKey(serviceId);
  if (key === undefined) return;
  const payload = await vault.get(sharedKey);
  if (payload === null || payload === "") return;
  await vault.set(key, payload);
}

export async function migrateToPerServiceOAuthKeys(vault: NimbusVault): Promise<void> {
  const msShared = await vault.get("microsoft.oauth");
  if (msShared !== null && msShared !== "") {
    for (const key of Object.values(MICROSOFT_SERVICE_VAULT_KEYS)) {
      const existing = await vault.get(key); // NOSONAR S9382: each key's read decides its own write, and the writes must stay sequential (see the set below) - reading every key up front would also change what a mid-loop failure leaves migrated
      // Behind the recovering vault an item another Nimbus build owns reads as null, so the owner's
      // readable shared token replaces it (intended: access is restored). A locked keychain throws.
      if (existing === null || existing === "") {
        await vault.set(key, msShared); // NOSONAR S9382: vault writes stay sequential - the macOS Keychain backend updates `.keyindex.json` with an unlocked read-modify-write, so concurrent set() calls lose index entries
      }
    }
  }
}

export async function clearOAuthVaultIfProviderUnused(
  vault: NimbusVault,
  db: Database,
  removedServiceId: string,
): Promise<string[]> {
  const cleared: string[] = [];
  if (GOOGLE_CONNECTOR_SERVICES.has(removedServiceId)) {
    if (countItemsForAnyService(db, GOOGLE_SERVICES) === 0) {
      await vault.delete("google.oauth");
      cleared.push("google.oauth");
      for (const key of Object.values(GOOGLE_SERVICE_VAULT_KEYS)) {
        await vault.delete(key); // NOSONAR S9382: fail-fast - on the first failure handleConnectorRemove restores every Google OAuth key, and a still-in-flight sibling delete would race that restore (as would macOS's unlocked `.keyindex.json` read-modify-write)
        cleared.push(key);
      }
    }
  }
  if (MICROSOFT_CONNECTOR_SERVICES.has(removedServiceId)) {
    if (countItemsForAnyService(db, MICROSOFT_SERVICES) === 0) {
      await vault.delete("microsoft.oauth");
      cleared.push("microsoft.oauth");
      for (const key of Object.values(MICROSOFT_SERVICE_VAULT_KEYS)) {
        await vault.delete(key); // NOSONAR S9382: fail-fast - on the first failure handleConnectorRemove restores `microsoft.oauth`, and a still-in-flight sibling delete would race that write through macOS's unlocked `.keyindex.json` read-modify-write
        cleared.push(key);
      }
    }
  }
  return cleared;
}

export type ConnectorSecretKeyOf<S extends ConnectorServiceId> = [
  (typeof CONNECTOR_VAULT_SECRET_KEYS)[S][number],
] extends [never]
  ? never
  : (typeof CONNECTOR_VAULT_SECRET_KEYS)[S][number] extends `${S}.${infer K}`
    ? K
    : never;

export async function readConnectorSecret<S extends ConnectorServiceId>(
  vault: NimbusVault,
  serviceId: S,
  keyName: ConnectorSecretKeyOf<S>,
): Promise<string | null> {
  const fullKey = `${serviceId}.${keyName}`;
  return vault.get(fullKey);
}

/** What the Vault can say about the key without reading it; `absent` where it cannot tell. */
export async function probeConnectorSecret<S extends ConnectorServiceId>(
  vault: NimbusVault,
  serviceId: S,
  keyName: ConnectorSecretKeyOf<S>,
): Promise<VaultProbe> {
  const key = `${serviceId}.${keyName}`;
  if (vault.probeReadable !== undefined) return vault.probeReadable(key);
  return (await vault.holdsNothing?.(key)) === false ? "locked" : "absent";
}

export async function writeConnectorSecret<S extends ConnectorServiceId>(
  vault: NimbusVault,
  serviceId: S,
  keyName: ConnectorSecretKeyOf<S>,
  value: string,
): Promise<void> {
  const fullKey = `${serviceId}.${keyName}`;
  return vault.set(fullKey, value);
}

export async function deleteConnectorSecret<S extends ConnectorServiceId>(
  vault: NimbusVault,
  serviceId: S,
  keyName: ConnectorSecretKeyOf<S>,
): Promise<void> {
  const fullKey = `${serviceId}.${keyName}`;
  return vault.delete(fullKey);
}

export type SharedOAuthProvider = "google" | "microsoft";

export function sharedOAuthKey(provider: SharedOAuthProvider): `${SharedOAuthProvider}.oauth` {
  return `${provider}.oauth`;
}

/**
 * Vault keys that more than one connector reads: the per-service OAuth keys, the shared
 * `google.oauth` / `microsoft.oauth` pair, and `github.pat` (read by the GitHub Actions and
 * billing syncs too). Lets a caller turn an unreadable key into every connector it affects
 * without writing a connector key literal of its own (D11).
 */
function buildSharedCredentialServices(): Readonly<Record<string, readonly ConnectorServiceId[]>> {
  const out: Record<string, readonly ConnectorServiceId[]> = {
    [sharedOAuthKey("google")]: [...GOOGLE_SERVICES] as ConnectorServiceId[],
    [sharedOAuthKey("microsoft")]: [...MICROSOFT_SERVICES] as ConnectorServiceId[],
    "github.pat": ["github", "github_actions", "github_billing", "supply_chain"],
  };
  for (const map of [GOOGLE_SERVICE_VAULT_KEYS, MICROSOFT_SERVICE_VAULT_KEYS]) {
    for (const [service, key] of Object.entries(map)) {
      if (key !== undefined) out[key] = [service as ConnectorServiceId];
    }
  }
  return out;
}

export const SHARED_CREDENTIAL_SERVICES: Readonly<Record<string, readonly ConnectorServiceId[]>> =
  buildSharedCredentialServices();
