import { CHATOPS_CHANNEL_SALT } from "../chatops/channel-salt.ts";
import {
  credentialsReusedFrom,
  normalizeConnectorServiceId,
} from "../connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { SHARED_CREDENTIAL_SERVICES } from "../connectors/connector-vault.ts";
import { RECOVERY_SEED_VAULT_KEY } from "../db/recovery-seed.ts";
import {
  PUBLISHER_KEY_FP_VAULT_PREFIX,
  PUBLISHER_KEY_VAULT_PREFIX,
} from "../extensions/publisher-keys.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import { POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import { SHARE_SIGNING_PRIVKEY, SHARE_SIGNING_PUBKEY } from "../share/share-keypair.ts";
import { TEAM_VAULT_PREFIX } from "../teamvault/team-vault-keys.ts";
import {
  TOOLGEN_SIGNING_KEY_PREFIX,
  TOOLGEN_SIGNING_PRIVKEY,
  TOOLGEN_SIGNING_PUBKEY,
} from "../toolgen/toolgen-keypair.ts";
import { codeUnitCompare } from "../util/code-unit-compare.ts";
import type { RegenerateGroup } from "./vault-recovery-messages.ts";

export type VaultKeyClass =
  | { kind: "regenerate"; group: RegenerateGroup }
  | { kind: "owner" }
  | { kind: "reinstall"; publisherId: string }
  | { kind: "ephemeral" };

/**
 * The nine gateway-own keys Nimbus may regenerate when this build cannot read them. An EXACT
 * map, never a prefix: a key the table does not name is the owner's and is never regenerated
 * or deleted.
 */
const REGENERATE_KEYS: ReadonlyMap<string, RegenerateGroup> = new Map<string, RegenerateGroup>([
  [POLICY_SIGNING_PRIVKEY, "policy"],
  [POLICY_SIGNING_PUBKEY, "policy"],
  [SHARE_SIGNING_PRIVKEY, "share"],
  [SHARE_SIGNING_PUBKEY, "share"],
  [TOOLGEN_SIGNING_PRIVKEY, "toolgen"],
  [TOOLGEN_SIGNING_PUBKEY, "toolgen"],
  [FEDERATION_IDENTITY_VAULT_KEY, "federation"],
  [CHATOPS_CHANNEL_SALT, "chatops"],
  [RECOVERY_SEED_VAULT_KEY, "backup"],
]);

/**
 * Per-tool credentials are `toolgen.<toolId>.<host-slug>` (`toolCredentialKey`, which composes
 * the key and exports no pattern of its own). `assertSafeToolId` confines a tool id to
 * `[A-Za-z0-9_-]{1,64}`, and the slug escapes every `.`, so it holds no dot. Only that exact
 * shape is ephemeral (the boot sweep deletes it); anything else, such as `toolgen.x`, is the
 * owner's. The signing keys are checked first, so they never reach this rule.
 */
const TOOLGEN_CREDENTIAL_SHAPE = /^toolgen\.[A-Za-z0-9_-]{1,64}\.[^.]+$/;

function publisherIdAfter(rest: string): string | null {
  const dot = rest.indexOf(".");
  // Fingerprint form: `<fp>.<publisherId>`; the id is everything after the FIRST dot.
  return dot > 0 && dot < rest.length - 1 ? rest.slice(dot + 1) : null;
}

export function classifyVaultKey(key: string): VaultKeyClass {
  const group = REGENERATE_KEYS.get(key);
  if (group !== undefined) return { kind: "regenerate", group };
  // The fingerprint prefix is tested first; each prefix includes its trailing ".".
  if (key.startsWith(PUBLISHER_KEY_FP_VAULT_PREFIX)) {
    const id = publisherIdAfter(key.slice(PUBLISHER_KEY_FP_VAULT_PREFIX.length));
    if (id !== null) return { kind: "reinstall", publisherId: id };
  }
  if (key.startsWith(PUBLISHER_KEY_VAULT_PREFIX)) {
    const id = key.slice(PUBLISHER_KEY_VAULT_PREFIX.length);
    if (id.length > 0) return { kind: "reinstall", publisherId: id };
  }
  if (TOOLGEN_CREDENTIAL_SHAPE.test(key) && !key.startsWith(TOOLGEN_SIGNING_KEY_PREFIX)) {
    return { kind: "ephemeral" };
  }
  return { kind: "owner" };
}

const MANIFEST_SERVICES_BY_KEY: ReadonlyMap<string, readonly string[]> = (() => {
  const out = new Map<string, string[]>();
  for (const [service, keys] of Object.entries(CONNECTOR_VAULT_SECRET_KEYS)) {
    for (const key of keys as readonly string[]) {
      out.set(key, [...(out.get(key) ?? []), service]);
    }
  }
  return out;
})();

/** The connectors affected by a set of unreadable Vault keys. Sorted, de-duplicated. */
export function connectorsForVaultKeys(keys: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    for (const s of MANIFEST_SERVICES_BY_KEY.get(key) ?? []) out.add(s);
    if (Object.hasOwn(SHARED_CREDENTIAL_SERVICES, key)) {
      for (const s of SHARED_CREDENTIAL_SERVICES[key] ?? []) out.add(s);
    }
  }
  return [...out].sort(codeUnitCompare);
}

/**
 * The service whose sign-in replaces `serviceId`'s credential: the credential-owning service for a
 * connector that syncs with another's keys (athena through aws, github_actions through github),
 * otherwise the connector itself. `nimbus connector auth <companion>` is refused and names the
 * owner, so a recovery command must name the owner directly.
 */
export function authTargetFor(serviceId: string): string {
  const id = normalizeConnectorServiceId(serviceId);
  return id === null ? serviceId : (credentialsReusedFrom(id) ?? serviceId);
}

/** The deduplicated, sorted sign-in targets for `connectors` (`authTargetFor` each). */
export function authTargetsFor(connectors: Iterable<string>): string[] {
  return [...new Set([...connectors].map(authTargetFor))].sort(codeUnitCompare);
}

/**
 * The command that stores `serviceId`'s unreadable credential again, when it is NOT the
 * connector's sign-in (`nimbus connector auth <authTargetFor>`), else `undefined`:
 *  - a team-pinned key (`teamvault.<entry>.<connectorKey>`) is the team entry's, which a sign-in
 *    never writes: `nimbus team vault put <entry> <service> --secret <connectorKey>=<value>`;
 *  - an extension connector (`ext_`) has no sign-in: `nimbus extension credential set`, with the
 *    credential name when the key is the extension's own `ext.<serviceId>.<name>`.
 * Key NAMES only.
 */
export function credentialRecoveryCommand(
  serviceId: string,
  keys: readonly string[],
): string | undefined {
  const team = keys.find((k) => k.startsWith(TEAM_VAULT_PREFIX));
  if (team !== undefined) {
    const rest = team.slice(TEAM_VAULT_PREFIX.length);
    const dot = rest.indexOf(".");
    const entry = dot > 0 ? rest.slice(0, dot) : "<entry>";
    const field = dot > 0 ? rest.slice(dot + 1) : "<key>";
    return `nimbus team vault put ${entry} ${authTargetFor(serviceId)} --secret ${field}=<value>`;
  }
  if (serviceId.startsWith("ext_")) {
    const own = `ext.${serviceId}.`;
    const name = keys.find((k) => k.startsWith(own))?.slice(own.length) ?? "<name>";
    return `nimbus extension credential set <extension id> ${name} (nimbus extension list names the id)`;
  }
  return undefined;
}

/** The recovery command for `serviceId`: `credentialRecoveryCommand`, else its sign-in. */
export function recoveryCommandFor(serviceId: string, keys: readonly string[]): string {
  return (
    credentialRecoveryCommand(serviceId, keys) ??
    `nimbus connector auth ${authTargetFor(serviceId)}`
  );
}
