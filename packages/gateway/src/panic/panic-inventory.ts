/**
 * What `nimbus panic` would close and what the owner must rotate by hand (spec § Rotation list,
 * § --plan). `panic.plan` prints this as the panic card; the run takes it before its first step.
 *
 * READ-ONLY: nothing here revokes, deletes or creates anything. In particular it never calls an
 * `ensure*` key helper (they create keys); key presence is a `vault.get` or a `listKeys`. No secret
 * value leaves this module: entries carry service names, credential kinds and links only.
 *
 * Vault keys are enumerated with `NimbusVault.listKeys`, by prefix for the generated-tool and
 * Team-Vault keyspaces and in full for connector and OAuth keys.
 */
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { OAUTH_PROVIDERS, type OAuthProvider } from "../auth/oauth-registry.ts";
import { CLIP_TOKENS_VAULT_KEY, loadApiTokens } from "../clips/clip-token-store.ts";
import {
  type ConnectorServiceId,
  GOOGLE_CONNECTOR_SERVICES,
  MICROSOFT_CONNECTOR_SERVICES,
} from "../connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { perServiceOAuthVaultKey } from "../connectors/connector-vault.ts";
import type { DelegationStore } from "../engine/delegation-store.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import type { NamespaceStore } from "../federation/namespace-store.ts";
import { IDENTITY_SCIM_BEARER_KEY } from "../identity/identity-vault.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY } from "../ipc/http-auth.ts";
import { boxKeypairFromSecretKey } from "../ipc/lan-crypto.ts";
import { anchorPinIsOwnKey } from "../policy/anchor-keypair.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import { SHARE_SIGNING_PUBKEY } from "../share/share-keypair.ts";
import { TEAM_VAULT_PREFIX } from "../teamvault/team-vault-keys.ts";
import type { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { listToolCredentials } from "../toolgen/toolgen-credentials.ts";
import { TOOLGEN_SIGNING_PRIVKEY, TOOLGEN_SIGNING_PUBKEY } from "../toolgen/toolgen-keypair.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  GENERIC_ROTATE_AT,
  NO_CREDENTIAL,
  OAUTH_ROTATION_TABLE,
  ROTATION_TABLE,
} from "./panic-rotation-table.ts";
import type { PanicStepName } from "./panic-types.ts";

export type RotationEntry = {
  source: "connector" | "oauth" | "toolgen" | "teamvault";
  service: string;
  credential: string;
  rotateAt: string;
};

export type PanicInventory = {
  counts: Record<PanicStepName, number>;
  peers: { peerId: string; name: string; fingerprint: string }[];
  /**
   * True when this machine governs itself as the policy anchor (its pin is its own anchor key,
   * `anchorPinIsOwnKey`): the same rule the run uses to report the anchor rotation and its
   * `nimbus policy freeze` note, so the card and the run agree.
   */
  policyAnchor: boolean;
  /**
   * THIS machine's identity fingerprint (`peerFingerprint` of its federation identity public key), as
   * its peers see it: the owner keeps it to run `nimbus team revoke-peer <fingerprint>` on another
   * machine if this one is lost. `null` when no valid identity is stored (none is created here).
   */
  selfFingerprint: string | null;
  rotation: RotationEntry[];
};

/**
 * Every Vault key that authenticates a caller of the local HTTP API (step 3). The clip store holds
 * the clipper and agent tokens as one map; the others are one bearer each. The test greps gateway
 * source for `http_api.*` and `*.bearer` key literals, so a new bearer cannot be missed.
 */
export const PANIC_HTTP_BEARER_KEYS: readonly string[] = [
  HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY,
  CLIP_TOKENS_VAULT_KEY,
  IDENTITY_SCIM_BEARER_KEY,
];

export interface PanicInventoryDeps {
  readonly vault: NimbusVault;
  readonly lanListening: () => boolean;
  readonly chatopsRunning: () => boolean;
  readonly delegations: Pick<DelegationStore, "countUnrevoked">;
  readonly grants: Pick<NamespaceStore, "activeGrantSummary">;
  /** Team-vault grants are federated grants too: step 5 revokes them with the namespace grants. */
  readonly teamVaultGrants: Pick<TeamVaultStore, "activeGrantSummary">;
  readonly lanPeers: Pick<LocalIndex, "listLanPeers">;
  readonly policy: Pick<PolicyStore, "loadAnchorPin">;
}

/** The fingerprint a peer's pinned LAN key is shown and addressed by (32 hex of SHA-256). */
export function peerFingerprint(pubkey: Uint8Array): string {
  return publisherKeyFingerprint(Buffer.from(pubkey).toString("base64"));
}

/** This machine's identity fingerprint, read from the Vault WITHOUT creating an identity. */
async function selfFingerprint(vault: NimbusVault): Promise<string | null> {
  const stored = await vault.get(FEDERATION_IDENTITY_VAULT_KEY);
  if (stored === null) return null;
  const secret = new Uint8Array(Buffer.from(stored, "base64"));
  // A corrupt value is what `loadOrCreateFederationIdentity` would replace: no fingerprint to keep.
  if (secret.length !== 32) return null;
  return peerFingerprint(boxKeypairFromSecretKey(secret).publicKey);
}

/** Plain code-unit order: the same on every machine, whatever its locale. */
function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

const present = async (vault: NimbusVault, key: string): Promise<boolean> =>
  (await vault.get(key)) !== null;

/**
 * Step 3's count: one per bearer key present, except the clip store, which counts its tokens (an
 * unreadable store counts 0, as `revokeClipToken(vault, "*")` deletes nothing then).
 */
async function countHttpBearers(vault: NimbusVault): Promise<number> {
  let n = 0;
  for (const key of PANIC_HTTP_BEARER_KEYS) {
    if (key === CLIP_TOKENS_VAULT_KEY) n += Object.keys(await loadApiTokens(vault)).length;
    else if (await present(vault, key)) n++;
  }
  return n;
}

/**
 * Step 8's count, as `rotateSigningKeys` counts a pair that existed. The anchor pair counts only
 * when this machine governs itself (its pin is its own anchor key, `anchorPinIsOwnKey`): the run
 * rotates it either way but reports it only then.
 */
async function countSigningPairs(
  vault: NimbusVault,
  policy: Pick<PolicyStore, "loadAnchorPin">,
): Promise<number> {
  const share = await present(vault, SHARE_SIGNING_PUBKEY);
  const toolgen =
    (await present(vault, TOOLGEN_SIGNING_PRIVKEY)) ||
    (await present(vault, TOOLGEN_SIGNING_PUBKEY));
  const anchor = await anchorPinIsOwnKey(vault, policy);
  return [share, toolgen, anchor].filter(Boolean).length;
}

function collectPeers(deps: PanicInventoryDeps, grantPeers: readonly string[]) {
  const byId = new Map<string, { peerId: string; name: string; fingerprint: string }>();
  for (const row of deps.lanPeers.listLanPeers()) {
    byId.set(row.peer_id, {
      peerId: row.peer_id,
      name: row.display_name ?? row.peer_id,
      fingerprint: peerFingerprint(row.peer_pubkey),
    });
  }
  for (const peerId of grantPeers) {
    // A grant whose peer is no longer paired: no pinned key is left to fingerprint.
    if (!byId.has(peerId)) byId.set(peerId, { peerId, name: peerId, fingerprint: "" });
  }
  return [...byId.values()].sort((a, b) => compareText(a.peerId, b.peerId));
}

/** The OAuth grant each Vault key belongs to: the provider key and its per-service mirrors. */
function oauthKeyOwners(): Map<string, OAuthProvider> {
  const owners = new Map<string, OAuthProvider>();
  for (const p of Object.values(OAUTH_PROVIDERS)) owners.set(p.vaultKey, p.id);
  for (const id of Object.keys(CONNECTOR_VAULT_SECRET_KEYS) as ConnectorServiceId[]) {
    const mirror = perServiceOAuthVaultKey(id);
    if (mirror === undefined) continue;
    if (GOOGLE_CONNECTOR_SERVICES.has(id)) owners.set(mirror, "google");
    else if (MICROSOFT_CONNECTOR_SERVICES.has(id)) owners.set(mirror, "microsoft");
  }
  return owners;
}

function connectorAndOauthEntries(keys: ReadonlySet<string>): RotationEntry[] {
  const owners = oauthKeyOwners();
  const providers = new Set<OAuthProvider>();
  for (const [key, provider] of owners) if (keys.has(key)) providers.add(provider);
  const out: RotationEntry[] = [...providers]
    .sort(compareText)
    .map((p) => ({ source: "oauth", service: p, ...OAUTH_ROTATION_TABLE[p] }));

  const services = Object.entries(CONNECTOR_VAULT_SECRET_KEYS)
    .filter(([, list]) => (list as readonly string[]).some((k) => !owners.has(k) && keys.has(k)))
    .map(([id]) => id)
    .sort(compareText);
  for (const service of services) {
    const info = ROTATION_TABLE[service];
    if (info === undefined || info.credential === NO_CREDENTIAL) continue;
    out.push({ source: "connector", service, ...info });
  }
  return out;
}

async function toolgenEntries(vault: NimbusVault): Promise<RotationEntry[]> {
  const creds = await listToolCredentials(vault);
  return creds
    .toSorted((a, b) => compareText(a.toolId, b.toolId) || compareText(a.host, b.host))
    .map(({ toolId, host }) => ({
      source: "toolgen",
      service: toolId,
      credential: `credential for ${host}`,
      rotateAt: GENERIC_ROTATE_AT,
    }));
}

/** One entry per Team-Vault entry: its keys mirror a connector's, which names the credential. */
async function teamVaultEntries(vault: NimbusVault): Promise<RotationEntry[]> {
  const services = new Map<string, Set<string>>();
  for (const key of await vault.listKeys(TEAM_VAULT_PREFIX)) {
    const [entry, service] = key.slice(TEAM_VAULT_PREFIX.length).split(".");
    if (entry === undefined || entry === "" || service === undefined) continue;
    const set = services.get(entry) ?? new Set<string>();
    set.add(service);
    services.set(entry, set);
  }
  return [...services.entries()]
    .sort(([a], [b]) => compareText(a, b))
    .map(([entry, set]) => {
      const svc = [...set].sort(compareText);
      const info = svc.length === 1 ? ROTATION_TABLE[svc[0] ?? ""] : undefined;
      return {
        source: "teamvault",
        service: entry,
        credential: `${info?.credential ?? "team secret"} (${svc.join(", ")})`,
        rotateAt: info?.rotateAt ?? GENERIC_ROTATE_AT,
      };
    });
}

export async function buildPanicInventory(deps: PanicInventoryDeps): Promise<PanicInventory> {
  const { vault } = deps;
  const grants = deps.grants.activeGrantSummary();
  const tvGrants = deps.teamVaultGrants.activeGrantSummary();
  const peers = collectPeers(deps, [...grants.peers, ...tvGrants.peers]);
  const counts: Record<PanicStepName, number> = {
    lan_stop: deps.lanListening() ? 1 : 0,
    chatops_stop: deps.chatopsRunning() ? 1 : 0,
    http_bearers: await countHttpBearers(vault),
    delegations: deps.delegations.countUnrevoked(),
    federation_grants: grants.count + tvGrants.count,
    lan_pairings: deps.lanPeers.listLanPeers().length,
    identity_key: 1,
    signing_keys: await countSigningPairs(vault, deps.policy),
  };
  const keys = new Set(await vault.listKeys());
  const rotation = [
    ...connectorAndOauthEntries(keys),
    ...(await toolgenEntries(vault)),
    ...(await teamVaultEntries(vault)),
  ];
  return {
    counts,
    peers,
    policyAnchor: await anchorPinIsOwnKey(vault, deps.policy),
    selfFingerprint: await selfFingerprint(vault),
    rotation,
  };
}
