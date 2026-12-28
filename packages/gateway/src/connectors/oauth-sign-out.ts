/** What `connector remove` does with the sign-ins the Google and the Microsoft connectors share. */
import type { Database } from "bun:sqlite";
import { connectedSyncTime } from "../db/connector-connected.ts";
import { countItemsForService } from "../sync/scheduler-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  type ConnectorServiceId,
  GOOGLE_CONNECTOR_SERVICES,
  MICROSOFT_CONNECTOR_SERVICES,
} from "./connector-catalog.ts";
import {
  perServiceOAuthVaultKey,
  type SharedOAuthProvider,
  sharedOAuthKey,
} from "./connector-vault.ts";
import { GOOGLE_OWN_KEY_ONLY_SERVICES } from "./google-oauth-scopes.ts";
import { COPYING, payloadCovers } from "./oauth-service-sign-in.ts";
import { isRetiredConnector, isRetiredConnectorVaultKey } from "./retired-connectors.ts";

const OWN_KEY_ONLY: ReadonlySet<string> = GOOGLE_OWN_KEY_ONLY_SERVICES;

interface Family {
  readonly provider: SharedOAuthProvider;
  readonly services: readonly ConnectorServiceId[];
}

function familyOf(serviceId: string): Family | undefined {
  if (GOOGLE_CONNECTOR_SERVICES.has(serviceId)) {
    return { provider: "google", services: [...GOOGLE_CONNECTOR_SERVICES] as ConnectorServiceId[] };
  }
  if (MICROSOFT_CONNECTOR_SERVICES.has(serviceId)) {
    return {
      provider: "microsoft",
      services: [...MICROSOFT_CONNECTOR_SERVICES] as ConnectorServiceId[],
    };
  }
  return undefined;
}

const ownKeysOf = (services: readonly ConnectorServiceId[]): string[] =>
  services.map(perServiceOAuthVaultKey).filter((key) => key !== undefined);

/** Every key a removal of `serviceId` may change: its provider's shared key and all own keys. */
export function oauthFamilyKeys(serviceId: string): readonly string[] {
  const family = familyOf(serviceId);
  return family === undefined
    ? []
    : [sharedOAuthKey(family.provider), ...ownKeysOf(family.services)];
}

/** Every value a removal can write to a key, given what the provider's keys held before it. */
export function removalWrites(before: readonly (string | null)[]): ReadonlySet<string> {
  return new Set([COPYING, ...before.filter((value) => value !== null)]);
}

export async function deleteKeys(vault: NimbusVault, keys: readonly string[]): Promise<void> {
  for (const key of keys) {
    await vault.delete(key); // NOSONAR S9382: fail-fast - on the first failure handleConnectorRemove restores every OAuth key of the provider, and a still-in-flight sibling delete would race that restore (as would macOS's unlocked `.keyindex.json` read-modify-write)
  }
}

/**
 * Deletes the keys that still hold what the removal read or wrote; `read` is what it read. Any other
 * value is a sign-in made meanwhile, and stays; a retired connector has none, so its key always goes.
 * Returns the keys that are gone.
 */
async function deleteUnlessChanged(
  vault: NimbusVault,
  keys: readonly string[],
  read: readonly (string | null)[],
): Promise<string[]> {
  const known = removalWrites(read);
  const gone: string[] = [];
  for (const key of keys) {
    if (!isRetiredConnectorVaultKey(key)) {
      const now = await lookUpKey(vault, key); // sequential, as in deleteKeys
      if (typeof now === "string" && now.trim() !== "" && !known.has(now)) continue;
    }
    await deleteKeys(vault, [key]);
    gone.push(key);
  }
  return gone;
}

interface Sibling {
  readonly service: ConnectorServiceId;
  readonly key: string;
  readonly payload: string;
  readonly held: boolean;
  /** It has indexed something, or has synced successfully (an empty mailbox indexes nothing). */
  readonly inUse: boolean;
}

function lookupFailed(): Error {
  return new Error("A saved sign-in could not be read, so the removal waits for the next start.");
}

/**
 * What a key holds: `null` for nothing, `undefined` for another build's item, which this one can only
 * delete. A lookup that failed for the moment throws: connectors may depend on the key, and the next
 * start finishes the removal.
 */
export async function lookUpKey(
  vault: NimbusVault,
  key: string,
): Promise<string | null | undefined> {
  // Asked before the read, which would record an unreadable key as a missing credential.
  const probe = await vault.probeReadable?.(key);
  if (probe === "unreadable") return undefined;
  if (probe === "absent") return null;
  const payload = await vault.get(key);
  if (payload !== null) return payload;
  if (probe !== undefined || (await vault.holdsNothing?.(key)) === false) throw lookupFailed();
  return null;
}

/**
 * `service`'s own key. Throws when its lookup failed for the moment, as `lookUpKey` does: a key
 * taken for present or for useless decides who gets a copy and who is kept. Another build's key
 * (`unreadable`) stays unreadable.
 */
async function readOwnKey(
  vault: NimbusVault,
  service: ConnectorServiceId,
): Promise<{ readonly payload: string; readonly held: boolean }> {
  const value = await lookUpKey(vault, perServiceOAuthVaultKey(service) ?? "");
  if (value === undefined) return { payload: "", held: true };
  return { payload: value ?? "", held: value !== null && value.trim() !== "" };
}

async function readSibling(
  vault: NimbusVault,
  db: Database,
  service: ConnectorServiceId,
): Promise<Sibling> {
  const own = await readOwnKey(vault, service);
  const inUse =
    countItemsForService(db, service) > 0 || connectedSyncTime(db, service).lastSyncMs !== null;
  return { service, key: perServiceOAuthVaultKey(service) ?? "", ...own, inUse };
}

/**
 * Signed in through a key of its own. A Google own key is written by that connector's sign-in only.
 * A Microsoft one can be a copy of another's sign-in, which earlier versions made at every start, so
 * its scopes decide, or its use when they do not name the connector.
 */
function hasOwnSignIn(provider: SharedOAuthProvider, s: Sibling): boolean {
  if (s.payload === COPYING) return false;
  if (provider === "google") return s.held;
  return payloadCovers(s.service, s.payload) ?? (s.held && s.inUse);
}

/**
 * Signed in only through the shared key, whose token covers it. `beforeOwnKeys`: no Microsoft
 * connector had an own key; when one has, a connector without one was removed.
 */
function usesShared(
  provider: SharedOAuthProvider,
  s: Sibling,
  shared: string,
  beforeOwnKeys: boolean,
): boolean {
  if (s.payload === COPYING) return false; // its own removal is not finished
  if (shared === "" || OWN_KEY_ONLY.has(s.service) || hasOwnSignIn(provider, s)) return false;
  if ((payloadCovers(s.service, shared) ?? s.inUse) === false) return false;
  return provider === "google" || beforeOwnKeys || s.held;
}

/**
 * The shared key stays only while it can serve a kept connector. When its token covers none (the
 * removed one signed in last under it), a kept one's own sign-in takes its place: one whose scopes
 * cover it, else one that records none. Returns whether the token is of no use to any kept one, and
 * must go.
 */
async function keepMicrosoftToken(
  vault: NimbusVault,
  shared: string,
  kept: readonly Sibling[],
): Promise<boolean> {
  if (shared === "" || kept.some((s) => payloadCovers(s.service, shared) !== false)) return false;
  const heir =
    kept.find((s) => payloadCovers(s.service, s.payload) === true) ??
    kept.find((s) => s.payload !== "" && payloadCovers(s.service, s.payload) === undefined);
  if (heir === undefined) return true;
  const sharedKey = sharedOAuthKey("microsoft");
  if ((await lookUpKey(vault, sharedKey)) !== shared) return false; // signed in meanwhile
  await vault.set(sharedKey, heir.payload);
  return false;
}

/** What removing one connector finds: the provider's sign-ins, and the connectors that stay. */
interface Removal {
  readonly provider: SharedOAuthProvider;
  /** The removed connector's own key. */
  readonly own: string;
  /** The shared token, `""` when there is none or it is `unreadable`. */
  readonly shared: string;
  readonly unreadable: boolean;
  readonly beforeOwnKeys: boolean;
  readonly siblings: readonly Sibling[];
  readonly viaShared: readonly Sibling[];
  readonly kept: readonly Sibling[];
}

/** Gives each kept connector that used the shared key its own copy; returns the keys none of them needs. */
async function handOverToKept(vault: NimbusVault, r: Removal): Promise<string[]> {
  if (r.provider === "microsoft" && r.beforeOwnKeys) await vault.set(r.own, COPYING);
  for (const s of r.viaShared) {
    // sequential: the macOS vault rewrites one key index per set
    const now = await lookUpKey(vault, s.key);
    if ((now ?? "") !== s.payload) continue; // signed in meanwhile
    await vault.set(s.key, r.shared);
  }
  const deletes = [r.own];
  if (r.provider === "microsoft") {
    if (await keepMicrosoftToken(vault, r.shared, r.kept)) deletes.push(sharedOAuthKey(r.provider));
    // Copies that earlier versions made of another connector's sign-in.
    deletes.push(...r.siblings.filter((s) => s.held && !r.kept.includes(s)).map((s) => s.key));
  } else if (r.shared !== "" || r.unreadable) {
    deletes.push(sharedOAuthKey(r.provider));
  }
  return deletes;
}

/**
 * Removing a Google or Microsoft connector signs it out, also after a restart, and leaves the
 * provider's other connectors signed in. With none of those left, every key of the provider goes.
 * Otherwise a Google connector that used the shared key gets its own copy and the shared key goes;
 * Microsoft's stays, because a kept one may still be served by it (`resolveMicrosoftKey`), and the
 * missing own key says the removed one is signed out. Every write comes before the first delete, so an interrupted
 * removal, which the next start finishes, never leaves a kept connector without its sign-in.
 * Returns the deleted keys.
 */
export async function clearOAuthVaultIfProviderUnused(
  vault: NimbusVault,
  db: Database,
  removedServiceId: string,
): Promise<string[]> {
  const removed = removedServiceId as ConnectorServiceId;
  const family = familyOf(removed);
  const own = perServiceOAuthVaultKey(removed);
  if (family === undefined || own === undefined) return [];
  const { provider } = family;
  const sharedKey = sharedOAuthKey(provider);
  const stored = await lookUpKey(vault, sharedKey);
  const shared = stored ?? "";
  const removedOwn = await readOwnKey(vault, removed);
  const siblings = await Promise.all(
    family.services
      .filter((s) => s !== removed && !isRetiredConnector(s))
      .map((s) => readSibling(vault, db, s)),
  );
  const beforeOwnKeys =
    [removedOwn, ...siblings].some((s) => s.payload === COPYING) ||
    ![removedOwn, ...siblings].some((s) => s.held);
  const viaShared = siblings.filter((s) => usesShared(provider, s, shared, beforeOwnKeys));
  const kept = siblings.filter((s) => viaShared.includes(s) || hasOwnSignIn(provider, s));

  const read = [shared, removedOwn.payload, ...siblings.map((s) => s.payload)];
  let deletes = [own];
  if (isRetiredConnector(removed)) {
    // It is never signed in again, so the shared key cannot bring it back.
    if (kept.length === 0) deletes.push(sharedKey);
  } else if (kept.length === 0) {
    // The shared key first: alone it would look like one from before own keys, which serves every
    // connector, also one that was removed earlier.
    deletes = [sharedKey, own, ...ownKeysOf(family.services).filter((key) => key !== own)];
  } else {
    deletes = await handOverToKept(vault, {
      provider,
      own,
      shared,
      unreadable: stored === undefined,
      beforeOwnKeys,
      siblings,
      viaShared,
      kept,
    });
  }
  return await deleteUnlessChanged(vault, deletes, read);
}
