// packages/gateway/src/ipc/connector-rpc-handlers/oauth-token-keys.ts
// Where `connectorAuthOAuthPkce` (`auth/oauth.ts`) saves a PKCE token.
//
// A Google consent is saved under the SHARED key (`google.oauth`) by the flow and then mirrored to
// the service's own key. An own-key-only service (`GOOGLE_OWN_KEY_ONLY_SERVICES`: Google Calendar)
// is the exception: its token is saved straight to its own key and the shared key is never written.
// Since connectors 0.20.0 that token can carry `calendar` (event writes), and the shared key is what
// Drive, Meet and Gmail fall back to, so a calendar consent there would hand them a calendar-write
// token, and Gmail's scope read would report calendar scopes as Gmail's.
//
// A Microsoft consent is always saved to the connector's own key: each consent carries only that
// connector's permissions, so in a shared key the last sign-in would replace the others' token.
import type { OAuthProvider } from "../../auth/pkce.ts";
import {
  type ConnectorServiceId,
  MICROSOFT_CONNECTOR_SERVICES,
} from "../../connectors/connector-catalog.ts";
import {
  perServiceOAuthVaultKey,
  sharedOAuthKey,
  writePerServiceOAuthKey,
} from "../../connectors/connector-vault.ts";
import { GOOGLE_OWN_KEY_ONLY_SERVICES } from "../../connectors/google-oauth-scopes.ts";
import {
  COPYING,
  type MicrosoftConnectorServiceId,
  readOwnOAuthKey,
  resolveMicrosoftKey,
} from "../../connectors/oauth-service-sign-in.ts";
import { inOrder } from "../../util/in-order.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";

const OWN_KEY_ONLY: ReadonlySet<string> = GOOGLE_OWN_KEY_ONLY_SERVICES;

/**
 * The key the PKCE flow saves `id`'s token under INSTEAD of the provider's shared key, or
 * `undefined` when the flow keeps its shared key: a Microsoft connector and an own-key-only Google
 * one have their own.
 */
export function ownOnlyOAuthSaveKey(
  id: ConnectorServiceId,
  provider: OAuthProvider,
): string | undefined {
  const own =
    provider === "microsoft"
      ? MICROSOFT_CONNECTOR_SERVICES.has(id)
      : provider === "google" && OWN_KEY_ONLY.has(id);
  if (!own) return undefined;
  return perServiceOAuthVaultKey(id);
}

/** After a shared-key consent: copy the Google shared token to `id`'s own key. */
export async function mirrorSharedOAuthToken(
  vault: NimbusVault,
  id: ConnectorServiceId,
  provider: OAuthProvider,
): Promise<void> {
  if (provider === "google") {
    await writePerServiceOAuthKey(vault, id, sharedOAuthKey(provider));
  }
}

/**
 * Before the sign-in to `signingIn` is saved: each other Microsoft connector that uses the shared
 * token gets its own copy. With a first own key in the Vault, a connector without one reads as not
 * signed in. All are resolved before the first copy, which would change the answer for the next.
 * `COPYING` stands in for the new sign-in until it is saved: when a copy fails, the connectors
 * without one still use the shared token, and signing in again copies to the rest.
 */
export async function copySharedMicrosoftSignIns(
  vault: NimbusVault,
  signingIn: ConnectorServiceId,
): Promise<void> {
  const shared = sharedOAuthKey("microsoft");
  const others = ([...MICROSOFT_CONNECTOR_SERVICES] as MicrosoftConnectorServiceId[]).filter(
    (s) => s !== signingIn,
  );
  const keys = await Promise.all(others.map((s) => resolveMicrosoftKey(vault, s)));
  const copyTo = others.filter((_, i) => keys[i] === shared);
  if (copyTo.length === 0) return;
  // With an own key of its own already there, none of the others depends on there being no own key.
  const own = perServiceOAuthVaultKey(signingIn);
  if (own !== undefined && !(await readOwnOAuthKey(vault, signingIn)).held) {
    await vault.set(own, COPYING);
  }
  // One after another: the macOS vault rewrites one key index per set.
  await inOrder(copyTo, (s) => writePerServiceOAuthKey(vault, s, shared));
}

/**
 * macOS, after a Microsoft sign-in is saved: a shared key that another build stored serves nobody
 * here, and no sign-in writes over it, so it would be reported as unreadable for good. A locked
 * keychain is left alone, and a failed delete does not undo the sign-in: the next one tries again.
 */
export async function dropUnreadableSharedMicrosoftKey(vault: NimbusVault): Promise<void> {
  const shared = sharedOAuthKey("microsoft");
  try {
    if ((await vault.probeReadable?.(shared)) === "unreadable") await vault.delete(shared);
  } catch {
    // The sign-in itself is saved.
  }
}
