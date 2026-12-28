/** Which Google or Microsoft connector a stored sign-in belongs to. */
import { oauthScopesFromVaultPayload } from "../auth/oauth-vault-payload.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  type ConnectorServiceId,
  MICROSOFT_CONNECTOR_SERVICES,
  oauthProfileForService,
} from "./connector-catalog.ts";
import { perServiceOAuthVaultKey, sharedOAuthKey } from "./connector-vault.ts";

export type MicrosoftConnectorServiceId = "onedrive" | "outlook" | "teams";

const MICROSOFT_SERVICES = [...MICROSOFT_CONNECTOR_SERVICES] as MicrosoftConnectorServiceId[];

/**
 * Held under the own key of a connector that is being removed or signed in to, while the others that
 * used a shared Microsoft key from before own keys get theirs: when that is interrupted, the next
 * try must still copy to the rest.
 */
export const COPYING = JSON.stringify({ scopes: [] });

/** Gmail's full-access scope, the one Google scope whose address does not name the service. */
const GMAIL_FULL_SCOPE = "https://mail.google.com/";

/** `files` for `Files.Read.All` and `drive` for `https://www.googleapis.com/auth/drive.readonly`. */
function scopeFamily(scope: string): string {
  if (scope === GMAIL_FULL_SCOPE) return "gmail";
  const name = scope.slice(scope.lastIndexOf("/") + 1).toLowerCase();
  return name.split(".")[0] ?? "";
}

/** What `service`'s own consent asks for, without the scopes every consent has (`openid`, `User.Read`). */
function familiesOf(service: ConnectorServiceId): string[] {
  return oauthProfileForService(service)
    .defaultScopes.filter((scope) => scope.includes("."))
    .map(scopeFamily)
    .filter((family) => family !== "user");
}

/**
 * Whether the stored payload was granted a scope of `service`; undefined when it records no scopes,
 * so it cannot say.
 */
export function payloadCovers(
  service: ConnectorServiceId,
  payload: string | null,
): boolean | undefined {
  const scopes = oauthScopesFromVaultPayload(payload);
  return scopes === undefined ? undefined : scopesCover(service, scopes);
}

/** Whether `scopes`, separated by spaces, hold one that `service` asks for. */
export function scopesCover(service: ConnectorServiceId, scopes: string): boolean {
  const granted = new Set(scopes.split(/\s+/).map(scopeFamily));
  return familiesOf(service).some((family) => granted.has(family));
}

/**
 * `service`'s own key: its payload, and whether the Vault holds one, also one it cannot read. Where
 * the Vault can say so it is asked before the read: a null read of an unreadable key would count as
 * a missing credential of whichever connector is being checked (`probeConnectorConfigured`).
 */
export async function readOwnOAuthKey(
  vault: NimbusVault,
  service: ConnectorServiceId,
): Promise<{ readonly payload: string; readonly held: boolean }> {
  const key = perServiceOAuthVaultKey(service);
  if (key === undefined) return { payload: "", held: false };
  const probe = await vault.probeReadable?.(key);
  if (probe !== undefined && probe !== "readable") return { payload: "", held: probe !== "absent" };
  const payload = await vault.get(key);
  if (payload !== null) return { payload, held: payload.trim() !== "" };
  return { payload: "", held: (await vault.holdsNothing?.(key)) === false };
}

/**
 * The shared Microsoft key when it holds a token that `covers` accepts, else null. Sign-ins from
 * before each connector had its own token are under it.
 */
async function sharedMicrosoftKey(
  vault: NimbusVault,
  covers: (payload: string) => boolean,
): Promise<string | null> {
  const key = sharedOAuthKey("microsoft");
  const payload = await vault.get(key);
  return payload !== null && payload.trim() !== "" && covers(payload) ? key : null;
}

/**
 * The Vault key whose token `service` uses, or null when it is not signed in. Its own key, unless
 * that holds a copy of another connector's sign-in (earlier versions made those) or cannot be read
 * now; then the shared key, if its token serves `service`. With no own key, the shared key serves
 * only an install with no own key at all (or one that is still copying it): otherwise a
 * missing own key means the connector was removed or never connected.
 */
export async function resolveMicrosoftKey(
  vault: NimbusVault,
  service: MicrosoftConnectorServiceId,
): Promise<string | null> {
  const mine = await readOwnOAuthKey(vault, service);
  if (mine.payload === COPYING) return null;
  const mayCover = (payload: string): boolean => payloadCovers(service, payload) !== false;
  if (mine.held) {
    const own = perServiceOAuthVaultKey(service) ?? null;
    if (mine.payload === "") return (await sharedMicrosoftKey(vault, mayCover)) ?? own;
    if (mayCover(mine.payload)) return own;
    // Only a token KNOWN to serve it: an unknown one is no better than the copy.
    return sharedMicrosoftKey(vault, (payload) => payloadCovers(service, payload) === true);
  }
  const others = MICROSOFT_SERVICES.filter((s) => s !== service);
  const own = await Promise.all(others.map((s) => readOwnOAuthKey(vault, s)));
  // Before the shared key is read, so an unreadable one is not reported for a removed connector.
  if (own.some((o) => o.held) && !own.some((o) => o.payload === COPYING)) return null;
  return sharedMicrosoftKey(vault, mayCover);
}

export async function isMicrosoftSignedIn(
  vault: NimbusVault,
  service: MicrosoftConnectorServiceId,
): Promise<boolean> {
  return (await resolveMicrosoftKey(vault, service)) !== null;
}

/**
 * Boot, macOS after a build change: an own Microsoft key that this build cannot read is replaced by
 * the readable shared token, which its connector then uses, so the owner is not asked to sign in again
 * for a connector that works. Not by a token that does not cover the connector, and a key that is
 * ABSENT stays absent: that connector was removed or never connected. A locked keychain throws.
 */
export async function restoreUnreadableMicrosoftKeys(vault: NimbusVault): Promise<void> {
  if (vault.probeReadable === undefined) return;
  const shared = await vault.get(sharedOAuthKey("microsoft"));
  if (shared === null || shared === "") return;
  const covered = MICROSOFT_SERVICES.filter((s) => payloadCovers(s, shared) !== false);
  const keys = covered.map(perServiceOAuthVaultKey).filter((key) => key !== undefined);
  const probes = await Promise.all(keys.map(async (key) => await vault.probeReadable?.(key)));
  for (const key of keys.filter((_, i) => probes[i] === "unreadable")) {
    await vault.set(key, shared); // NOSONAR S9382: vault writes stay sequential - the macOS Keychain backend updates `.keyindex.json` with an unlocked read-modify-write, so concurrent set() calls lose index entries
  }
}
