/** Which Google or Microsoft connector a stored sign-in belongs to. */
import { oauthScopesFromVaultPayload } from "../auth/oauth-vault-payload.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  type ConnectorServiceId,
  MICROSOFT_CONNECTOR_SERVICES,
  oauthProfileForService,
} from "./connector-catalog.ts";
import { perServiceOAuthVaultKey, sharedOAuthKey } from "./connector-vault.ts";

const MICROSOFT_SERVICES = [...MICROSOFT_CONNECTOR_SERVICES] as ConnectorServiceId[];

/**
 * Held under a removed connector's own key while the others that used a shared Microsoft key from
 * before own keys get theirs: a removal that was interrupted there must still copy to the rest.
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
  if (scopes === undefined) return undefined;
  const granted = scopes.split(/\s+/).map(scopeFamily);
  return familiesOf(service).some((family) => granted.includes(family));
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
 * Every Microsoft connector uses the token under the shared key, so the token cannot say which of
 * them the owner connected: each one's own key does. `connector auth` writes it and
 * `connector remove` deletes it, so a removed one stays removed while another keeps the token. A
 * shared key with no own key at all comes from before own keys, and serves all of them; so it does,
 * but for the removed one, while a removal is copying it.
 */
export async function isMicrosoftSignedIn(
  vault: NimbusVault,
  service: ConnectorServiceId,
): Promise<boolean> {
  const mine = await readOwnOAuthKey(vault, service);
  if (mine.payload === COPYING) return false;
  if (!mine.held) {
    const others = MICROSOFT_SERVICES.filter((s) => s !== service);
    const own = await Promise.all(others.map((s) => readOwnOAuthKey(vault, s)));
    // Before the shared key is read, so an unreadable one is not reported for a removed connector.
    if (own.some((o) => o.held) && !own.some((o) => o.payload === COPYING)) return false;
  }
  const shared = await vault.get(sharedOAuthKey("microsoft"));
  return shared !== null && shared.trim() !== "";
}

/**
 * Boot, macOS after a build change: an own Microsoft key that this build cannot read is replaced by
 * the readable shared token, the one its connector uses, so the owner is not asked to sign in again
 * for a connector that works. Not by a token that does not cover the connector, and a key that is
 * ABSENT stays absent: that connector was removed or never connected. A locked keychain throws.
 */
export async function restoreUnreadableMicrosoftKeys(vault: NimbusVault): Promise<void> {
  if (vault.probeReadable === undefined) return;
  const shared = await vault.get(sharedOAuthKey("microsoft"));
  if (shared === null || shared === "") return;
  const covered = MICROSOFT_SERVICES.filter((s) => payloadCovers(s, shared) !== false);
  const keys = covered.map(perServiceOAuthVaultKey).filter((key) => key !== undefined);
  const probes = await Promise.all(keys.map((key) => vault.probeReadable?.(key)));
  for (const key of keys.filter((_, i) => probes[i] === "unreadable")) {
    await vault.set(key, shared); // NOSONAR S9382: vault writes stay sequential - the macOS Keychain backend updates `.keyindex.json` with an unlocked read-modify-write, so concurrent set() calls lose index entries
  }
}
