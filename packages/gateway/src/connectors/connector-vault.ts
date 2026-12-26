import type { Database } from "bun:sqlite";
import { oauthScopesFromVaultPayload } from "../auth/oauth-vault-payload.ts";
import { countItemsForAnyService } from "../sync/scheduler-store.ts";
import type { NimbusVault, VaultProbe } from "../vault/nimbus-vault.ts";
import {
  type ConnectorServiceId,
  MICROSOFT_CONNECTOR_SERVICES,
  oauthProfileForService,
} from "./connector-catalog.ts";
import type { CONNECTOR_VAULT_SECRET_KEYS } from "./connector-secrets-manifest.ts";
import {
  isRetiredConnector,
  isRetiredConnectorVaultKey,
  LIVE_GOOGLE_CONNECTOR_SERVICES,
} from "./retired-connectors.ts";

const LIVE_GOOGLE_SERVICES = [...LIVE_GOOGLE_CONNECTOR_SERVICES];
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

/** The Google keys a running connector reads: the shared one and the live services' own. */
export const LIVE_GOOGLE_OAUTH_VAULT_KEYS: readonly string[] = ALL_GOOGLE_OAUTH_VAULT_KEYS.filter(
  (key) => !isRetiredConnectorVaultKey(key),
);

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

/** The own OAuth keys of one provider's services, and the services that still run. */
interface OAuthFamily {
  readonly shared: `${SharedOAuthProvider}.oauth`;
  readonly ownKeys: Partial<Record<ConnectorServiceId, string>>;
  readonly live: readonly string[];
  /** Whether a read of `service`'s own key shows that the owner signed in to it. */
  readonly isSignedIn: (
    vault: NimbusVault,
    service: ConnectorServiceId,
    value: string | null,
  ) => boolean | Promise<boolean>;
}

/** `files` for `Files.Read.All`, also when the scope is written as a full address; else undefined. */
function scopeFamily(scope: string): string | undefined {
  const [family, ...rest] = scope
    .slice(scope.lastIndexOf("/") + 1)
    .toLowerCase()
    .split(".");
  return rest.length === 0 || family === "user" ? undefined : family;
}

/** Whether the stored payload was granted a scope that this Microsoft service asks for. */
function hasMicrosoftGrantFor(service: ConnectorServiceId, value: string | null): boolean {
  const granted = (oauthScopesFromVaultPayload(value) ?? "").split(" ").map(scopeFamily);
  return oauthProfileForService(service)
    .defaultScopes.map(scopeFamily)
    .some((family) => family !== undefined && granted.includes(family));
}

/** A Google own key is written by that service's sign-in only, so one that is there is a sign-in. */
async function hasGoogleSignIn(
  vault: NimbusVault,
  service: ConnectorServiceId,
  value: string | null,
): Promise<boolean> {
  if (value !== null) return value !== "";
  // Null is also the answer for an item another build owns; the Vault can say that it is there.
  const key = GOOGLE_SERVICE_VAULT_KEYS[service] ?? "";
  if (vault.probeReadable !== undefined) return (await vault.probeReadable(key)) !== "absent";
  return (await vault.holdsNothing?.(key)) === false;
}

const OAUTH_FAMILIES: readonly OAuthFamily[] = [
  {
    shared: "google.oauth",
    ownKeys: GOOGLE_SERVICE_VAULT_KEYS,
    live: LIVE_GOOGLE_SERVICES,
    isSignedIn: hasGoogleSignIn,
  },
  {
    shared: "microsoft.oauth",
    ownKeys: MICROSOFT_SERVICE_VAULT_KEYS,
    live: MICROSOFT_SERVICES,
    // An own key can be the copy of another service's sign-in that `migrateToPerServiceOAuthKeys`
    // makes at every start, so only its scopes, never its presence, show a sign-in.
    isSignedIn: (_vault, service, value) => hasMicrosoftGrantFor(service, value),
  },
];

/** Every key a removal of `serviceId` may delete: its provider's shared key and all own keys. */
export function oauthFamilyKeys(serviceId: string): readonly string[] {
  const family = OAUTH_FAMILIES.find((f) => Object.hasOwn(f.ownKeys, serviceId));
  return family === undefined ? [] : [family.shared, ...Object.values(family.ownKeys)];
}

/** The own-key payload of each service, in order. */
type OwnPayloads = readonly (readonly [service: ConnectorServiceId, payload: string | null])[];

/**
 * Every Microsoft connector reads the shared key, and the last sign-in wrote it. When that was the
 * removed connector's, another one's own sign-in takes its place; with no other sign-in to put there
 * it stays as it is. The startup copies of the removed one's sign-in under other own keys always go.
 * Returns the deleted keys.
 */
async function handOverMicrosoftKey(
  vault: NimbusVault,
  removed: ConnectorServiceId,
  others: OwnPayloads,
): Promise<string[]> {
  const shared = await vault.get("microsoft.oauth");
  const heir = others.find(([service, payload]) => hasMicrosoftGrantFor(service, payload))?.[1];
  const onlyRemoved =
    hasMicrosoftGrantFor(removed, shared) &&
    !others.some(([service]) => hasMicrosoftGrantFor(service, shared));
  if (onlyRemoved && typeof heir === "string") await vault.set("microsoft.oauth", heir);
  const copies: string[] = [];
  for (const [service, payload] of others) {
    const key = MICROSOFT_SERVICE_VAULT_KEYS[service];
    if (key === undefined || hasMicrosoftGrantFor(service, payload)) continue;
    if (!hasMicrosoftGrantFor(removed, payload)) continue;
    await vault.delete(key); // sequential, as the deletes of a whole provider below
    copies.push(key);
  }
  return copies;
}

/**
 * Removing a Google or Microsoft connector deletes its own key. The rest goes only when no other
 * running connector of the provider has items or a sign-in of its own: the user must stay signed
 * in to those. A retired connector takes the shared key at most, never a running one's key.
 * Returns the deleted keys.
 */
export async function clearOAuthVaultIfProviderUnused(
  vault: NimbusVault,
  db: Database,
  removedServiceId: string,
): Promise<string[]> {
  const removed = removedServiceId as ConnectorServiceId;
  const family = OAUTH_FAMILIES.find((f) => Object.hasOwn(f.ownKeys, removed));
  const own = family?.ownKeys[removed];
  if (family === undefined || own === undefined) return [];
  await vault.delete(own);
  const services = family.live.filter((s) => s !== removed) as ConnectorServiceId[];
  const others: OwnPayloads = await Promise.all(
    services.map(async (s) => [s, await vault.get(family.ownKeys[s] ?? "")] as const),
  );
  const signedIn = await Promise.all(
    others.map(([s, value]) => family.isSignedIn(vault, s, value)),
  );
  if (signedIn.includes(true) || countItemsForAnyService(db, services) !== 0) {
    const copies =
      family.shared === "microsoft.oauth" ? await handOverMicrosoftKey(vault, removed, others) : [];
    return [own, ...copies];
  }
  const rest = isRetiredConnector(removed)
    ? [family.shared]
    : [family.shared, ...Object.values(family.ownKeys).filter((key) => key !== own)];
  for (const key of rest) {
    await vault.delete(key); // NOSONAR S9382: fail-fast - on the first failure handleConnectorRemove restores every OAuth key of the provider, and a still-in-flight sibling delete would race that restore (as would macOS's unlocked `.keyindex.json` read-modify-write)
  }
  return [own, ...rest];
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
    [sharedOAuthKey("google")]: [...LIVE_GOOGLE_SERVICES] as ConnectorServiceId[],
    [sharedOAuthKey("microsoft")]: [...MICROSOFT_SERVICES] as ConnectorServiceId[],
    "github.pat": ["github", "github_actions", "github_billing", "supply_chain"],
  };
  for (const map of [GOOGLE_SERVICE_VAULT_KEYS, MICROSOFT_SERVICE_VAULT_KEYS]) {
    for (const [service, key] of Object.entries(map)) {
      // A retired connector's key must never ask the owner to sign in to it again.
      if (key !== undefined && !isRetiredConnector(service)) {
        out[key] = [service as ConnectorServiceId];
      }
    }
  }
  return out;
}

export const SHARED_CREDENTIAL_SERVICES: Readonly<Record<string, readonly ConnectorServiceId[]>> =
  buildSharedCredentialServices();
