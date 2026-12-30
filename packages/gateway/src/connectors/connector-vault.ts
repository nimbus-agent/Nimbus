import type { NimbusVault, VaultProbe } from "../vault/nimbus-vault.ts";
import { type ConnectorServiceId, MICROSOFT_CONNECTOR_SERVICES } from "./connector-catalog.ts";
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

/**
 * Fail closed: anything short of a clear "nothing is there" counts as present. `listKeys` is not
 * used: on Linux it returns `[]` when `secret-tool` fails, and on macOS it reads only the key index.
 */
export async function provablyAbsent(vault: NimbusVault, key: string): Promise<boolean> {
  try {
    if (vault.probeReadable !== undefined) return (await vault.probeReadable(key)) === "absent";
    if (vault.holdsNothing !== undefined) return (await vault.holdsNothing(key)) === true;
    return (await vault.get(key)) === null;
  } catch {
    return false;
  }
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
    "github.pat": ["github", "github_actions", "github_billing", "github_security", "supply_chain"],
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
