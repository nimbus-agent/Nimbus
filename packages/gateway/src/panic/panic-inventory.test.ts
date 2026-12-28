import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import { OAUTH_PROVIDERS } from "../auth/oauth-registry.ts";
import { addApiToken, revokeClipToken } from "../clips/clip-token-store.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { DelegationStore } from "../engine/delegation-store.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { SHARE_SIGNING_PUBKEY } from "../share/share-keypair.ts";
import { TEAM_VAULT_PREFIX, teamVaultKey } from "../teamvault/team-vault-keys.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { toolCredentialKey } from "../toolgen/toolgen-credentials.ts";
import { TOOLGEN_SIGNING_PRIVKEY, TOOLGEN_SIGNING_PUBKEY } from "../toolgen/toolgen-keypair.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import {
  buildPanicInventory,
  PANIC_HTTP_BEARER_KEYS,
  type PanicInventoryDeps,
} from "./panic-inventory.ts";
import { GENERIC_ROTATE_AT, NO_CREDENTIAL, ROTATION_TABLE } from "./panic-rotation-table.ts";
import { PANIC_STEP_ORDER } from "./panic-types.ts";

const SECRET = "s3cr3t-panic-seed-value-0xDEADBEEF";
const SRC = join(import.meta.dir, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
    .map((e) => join(e.parentPath, e.name));
}

/** Every string literal in non-test gateway source under `dir` that matches `re` (capture 1). */
function literalsIn(dir: string, re: RegExp): Set<string> {
  const found = new Set<string>();
  for (const f of sourceFiles(dir)) {
    for (const m of readFileSync(f, "utf8").matchAll(re)) {
      if (m[1] !== undefined) found.add(m[1]);
    }
  }
  return found;
}

function fixture(vault: NimbusVault = memVault()) {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const index = new LocalIndex(db);
  const delegations = new DelegationStore(db);
  const grants = new NamespaceStore(db);
  const policy = new PolicyStore(db);
  const state = { lan: false, chatops: false };
  const deps: PanicInventoryDeps = {
    vault,
    lanListening: () => state.lan,
    chatopsRunning: () => state.chatops,
    delegations,
    grants,
    teamVaultGrants: new TeamVaultStore(db),
    lanPeers: index,
    policy,
  };
  return { vault, index, db, delegations, grants, policy, state, deps };
}

const pubkey = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);

describe("buildPanicInventory — counts", () => {
  test("an empty machine: every step 0 except the identity key", async () => {
    const f = fixture();
    const inv = await buildPanicInventory(f.deps);
    expect(Object.keys(inv.counts)).toEqual([...PANIC_STEP_ORDER]);
    for (const step of PANIC_STEP_ORDER) {
      expect(inv.counts[step], step).toBe(step === "identity_key" ? 1 : 0);
    }
    expect(inv.peers).toEqual([]);
    expect(inv.rotation).toEqual([]);
    expect(inv.policyAnchor).toBe(false);
  });

  test("counts what each step would close, with the run's own definitions", async () => {
    const f = fixture();
    f.state.lan = true;
    f.state.chatops = true;
    await f.vault.set("http_api.deployment_token", SECRET);
    await f.vault.set("identity.scim.bearer", SECRET);
    await addApiToken(f.vault, "clipper", SECRET, ["clip"]);
    await addApiToken(f.vault, "agent", `${SECRET}-2`, ["clip"]);
    const now = Date.now();
    f.delegations.create({
      delegatePeer: "peer:a",
      scopeKind: "service",
      scopeValue: "github",
      expiresAt: now + 60_000,
    });
    // Expired but unrevoked: panic's revokeAll counts it, so the inventory does too.
    f.delegations.create({
      delegatePeer: "peer:a",
      scopeKind: "service",
      scopeValue: "slack",
      expiresAt: now - 1,
      nowMs: now - 10,
    });
    const revoked = f.delegations.create({
      delegatePeer: "peer:a",
      scopeKind: "service",
      scopeValue: "jira",
      expiresAt: now + 60_000,
    });
    f.delegations.revoke(revoked);
    f.grants.publish("eng", []);
    f.grants.publish("ops", []);
    f.grants.grant("eng", "peer:a", "viewer", false);
    f.grants.grant("ops", "peer:a", "viewer", false);
    f.grants.grant("eng", "peer:b", "viewer", false);
    f.grants.grant("ops", "peer:c", "viewer", false);
    f.grants.revoke("ops", "peer:c");
    f.index.addLanPeer({ peerId: "peer:a", peerPubkey: pubkey(1), direction: "inbound" });
    f.index.addLanPeer({ peerId: "peer:d", peerPubkey: pubkey(2), direction: "outbound" });
    await f.vault.set(SHARE_SIGNING_PUBKEY, "pub");
    await f.vault.set(TOOLGEN_SIGNING_PRIVKEY, "priv");
    await f.vault.set(TOOLGEN_SIGNING_PUBKEY, "pub");
    await f.vault.set(POLICY_SIGNING_PRIVKEY, "priv");
    // The anchor pair counts only when this machine governs itself (its pin is its own key).
    await f.vault.set(POLICY_SIGNING_PUBKEY, "anchor-pub");
    f.policy.pinAnchorPubkey("anchor-pub", "manual", now);

    const inv = await buildPanicInventory(f.deps);
    expect(inv.counts).toEqual({
      lan_stop: 1,
      chatops_stop: 1,
      http_bearers: 4,
      delegations: 2,
      federation_grants: 3,
      lan_pairings: 2,
      identity_key: 1,
      signing_keys: 3,
    });

    // Key-for-key with what the run's revoke helpers report on the same state.
    expect(f.delegations.revokeAll()).toBe(inv.counts.delegations);
    expect(f.grants.revokeAll().count).toBe(inv.counts.federation_grants);
    expect(f.index.removeAllLanPeers()).toBe(inv.counts.lan_pairings);
    expect(await revokeClipToken(f.vault, "*")).toBe(2);
  });

  test("an unreadable clip-token store counts as no clip tokens (the run deletes none)", async () => {
    const f = fixture();
    await f.vault.set("http_api.web_clipper_tokens", "{not json");
    const inv = await buildPanicInventory(f.deps);
    expect(inv.counts.http_bearers).toBe(await revokeClipToken(f.vault, "*"));
  });
});

test("clip tokens: only parsable entries count, as revokeClipToken counts them", async () => {
  const f = fixture();
  await f.vault.set(
    "http_api.web_clipper_tokens",
    JSON.stringify({
      good: { token: SECRET, scopes: ["clip"] },
      legacy: `${SECRET}-l`,
      bad: 42,
      empty: "",
    }),
  );
  const inv = await buildPanicInventory(f.deps);
  expect(inv.counts.http_bearers).toBe(2);
  expect(await revokeClipToken(f.vault, "*")).toBe(inv.counts.http_bearers);
});

describe("buildPanicInventory — peers and anchor", () => {
  test("peers are the union of grant holders and paired peers", async () => {
    const f = fixture();
    f.grants.publish("eng", []);
    f.grants.grant("eng", "peer:gone", "viewer", false);
    f.grants.grant("eng", "peer:a", "viewer", false);
    f.index.addLanPeer({
      peerId: "peer:a",
      peerPubkey: pubkey(7),
      direction: "inbound",
      displayName: "Laptop A",
    });
    f.index.addLanPeer({ peerId: "peer:b", peerPubkey: pubkey(8), direction: "outbound" });

    const inv = await buildPanicInventory(f.deps);
    const fp = (fill: number) =>
      publisherKeyFingerprint(Buffer.from(pubkey(fill)).toString("base64"));
    expect(inv.peers).toEqual([
      { peerId: "peer:a", name: "Laptop A", fingerprint: fp(7) },
      { peerId: "peer:b", name: "peer:b", fingerprint: fp(8) },
      // Granted but no longer paired: no pinned key is left to fingerprint.
      { peerId: "peer:gone", name: "peer:gone", fingerprint: "" },
    ]);
  });

  test("policyAnchor is true only when this machine's pin is its own anchor key", async () => {
    const f = fixture();
    expect((await buildPanicInventory(f.deps)).policyAnchor).toBe(false);
    f.policy.pinAnchorPubkey("pub", "manual", Date.now());
    // Pinned to another anchor's key: this machine does not govern itself.
    expect((await buildPanicInventory(f.deps)).policyAnchor).toBe(false);
    await f.vault.set(POLICY_SIGNING_PUBKEY, "pub");
    expect((await buildPanicInventory(f.deps)).policyAnchor).toBe(true);
  });
});

describe("buildPanicInventory — HTTP bearers", () => {
  test("the bearer list is every HTTP bearer Vault key named in gateway source", () => {
    const inCode = literalsIn(SRC, /["'`](http_api\.[a-z0-9_]+|[a-z0-9_.]+\.bearer)["'`]/g);
    expect([...PANIC_HTTP_BEARER_KEYS].sort()).toEqual([...inCode].sort());
  });
});

describe("buildPanicInventory — rotation list", () => {
  test("only services with a key present appear", async () => {
    const f = fixture();
    await f.vault.set("github.pat", SECRET);
    await f.vault.set("linear.api_key", SECRET);
    const inv = await buildPanicInventory(f.deps);
    expect(inv.rotation).toEqual([
      { source: "connector", service: "github", ...ROTATION_TABLE["github"] },
      { source: "connector", service: "linear", ...ROTATION_TABLE["linear"] },
    ] as typeof inv.rotation);
  });

  test("every service holding a credential appears once; local-setting services never", async () => {
    const f = fixture();
    for (const keys of Object.values(CONNECTOR_VAULT_SECRET_KEYS)) {
      for (const k of keys) await f.vault.set(k, SECRET);
    }
    const inv = await buildPanicInventory(f.deps);
    const connectorServices = inv.rotation
      .filter((r) => r.source === "connector")
      .map((r) => r.service);
    const oauthKeys = new Set(Object.values(OAUTH_PROVIDERS).map((p) => p.vaultKey));
    const expected = Object.entries(CONNECTOR_VAULT_SECRET_KEYS)
      .filter(([id, keys]) => keys.some((k) => !oauthKeys.has(k)) && hasCredential(id))
      .map(([id]) => id);
    expect(connectorServices.sort()).toEqual(expected.sort());
    expect(connectorServices).not.toContain("great_expectations");
  });

  test("each OAuth key used under auth/ appears as source oauth, never as a connector", async () => {
    const authKeys = literalsIn(join(SRC, "auth"), /["'`]([a-z0-9_]+\.oauth)["'`]/g);
    expect(authKeys.size).toBeGreaterThanOrEqual(3);
    for (const key of authKeys) {
      const f = fixture();
      await f.vault.set(key, SECRET);
      const inv = await buildPanicInventory(f.deps);
      expect(inv.rotation.length, key).toBe(1);
      expect(inv.rotation[0]?.source, key).toBe("oauth");
      // A provider's own key lists that provider; a per-service mirror lists the grant it copies.
      const owner = Object.values(OAUTH_PROVIDERS).find((p) => p.vaultKey === key)?.id;
      if (owner !== undefined) expect(inv.rotation[0]?.service, key).toBe(owner);
      else expect(["google", "microsoft"], key).toContain(inv.rotation[0]?.service ?? "");
    }
  });

  test("a per-service OAuth mirror lists its provider's grant once", async () => {
    const f = fixture();
    await f.vault.set("google_drive.oauth", SECRET);
    await f.vault.set("google_gmail.oauth", SECRET);
    await f.vault.set("outlook.oauth", SECRET);
    const inv = await buildPanicInventory(f.deps);
    expect(inv.rotation.map((r) => `${r.source}:${r.service}`)).toEqual([
      "oauth:google",
      "oauth:microsoft",
    ]);
  });

  test("generated-tool credentials appear by tool and host; the signing pair never does", async () => {
    const f = fixture();
    await f.vault.set(TOOLGEN_SIGNING_PRIVKEY, SECRET);
    await f.vault.set(TOOLGEN_SIGNING_PUBKEY, SECRET);
    await f.vault.set(toolCredentialKey("tg_weather", "api.my-weather_svc.io"), SECRET);
    await f.vault.set(toolCredentialKey("tg_weather", "backup.example.com"), SECRET);
    const inv = await buildPanicInventory(f.deps);
    expect(inv.rotation.map((r) => [r.source, r.service, r.credential])).toEqual([
      ["toolgen", "tg_weather", "credential for api.my-weather_svc.io"],
      ["toolgen", "tg_weather", "credential for backup.example.com"],
    ]);
    expect(JSON.stringify(inv.rotation)).not.toContain("signing");
  });

  test("Team-Vault entries appear once each, by entry", async () => {
    const f = fixture();
    await f.vault.set(teamVaultKey("ops-bot", "slack.bot_token"), SECRET);
    await f.vault.set(teamVaultKey("ops-bot", "slack.app_token"), SECRET);
    await f.vault.set(teamVaultKey("build", "github.pat"), SECRET);
    const inv = await buildPanicInventory(f.deps);
    expect(inv.rotation).toEqual([
      {
        source: "teamvault",
        service: "build",
        credential: `${ROTATION_TABLE["github"]?.credential} (github)`,
        rotateAt: ROTATION_TABLE["github"]?.rotateAt,
      },
      {
        source: "teamvault",
        service: "ops-bot",
        credential: `${ROTATION_TABLE["slack"]?.credential} (slack)`,
        rotateAt: ROTATION_TABLE["slack"]?.rotateAt,
      },
    ] as typeof inv.rotation);
  });

  test("a Team-Vault entry holding two services names both and claims neither one's page", async () => {
    const f = fixture();
    await f.vault.set(teamVaultKey("mixed", "slack.bot_token"), SECRET);
    await f.vault.set(teamVaultKey("mixed", "github.pat"), SECRET);
    // A key with no service part names no credential to rotate.
    await f.vault.set(`${TEAM_VAULT_PREFIX}orphan`, SECRET);
    const inv = await buildPanicInventory(f.deps);
    expect(inv.rotation).toEqual([
      {
        source: "teamvault",
        service: "mixed",
        credential: "team secret (github, slack)",
        rotateAt: GENERIC_ROTATE_AT,
      },
    ]);
  });
});

describe("buildPanicInventory — this machine's identity", () => {
  test("a stored identity of the wrong length gives no fingerprint and is left as it was", async () => {
    const f = fixture();
    const short = Buffer.from(new Uint8Array(16).fill(1)).toString("base64");
    await f.vault.set(FEDERATION_IDENTITY_VAULT_KEY, short);
    expect((await buildPanicInventory(f.deps)).selfFingerprint).toBeNull();
    expect(await f.vault.get(FEDERATION_IDENTITY_VAULT_KEY)).toBe(short);
  });
});

describe("buildPanicInventory — read-only and secret-free", () => {
  test("a seeded secret appears nowhere and nothing is written", async () => {
    const f = fixture();
    for (const keys of Object.values(CONNECTOR_VAULT_SECRET_KEYS)) {
      for (const k of keys) await f.vault.set(k, SECRET);
    }
    for (const p of Object.values(OAUTH_PROVIDERS)) await f.vault.set(p.vaultKey, SECRET);
    for (const k of PANIC_HTTP_BEARER_KEYS) await f.vault.set(k, SECRET);
    await addApiToken(f.vault, "clipper", SECRET, ["clip"]);
    await f.vault.set(toolCredentialKey("tg_x", "api.example.com"), SECRET);
    await f.vault.set(teamVaultKey("ops", "slack.bot_token"), SECRET);
    await f.vault.set(SHARE_SIGNING_PUBKEY, SECRET);
    await f.vault.set(POLICY_SIGNING_PUBKEY, SECRET);
    f.index.addLanPeer({ peerId: "peer:a", peerPubkey: pubkey(3), direction: "inbound" });

    const keysBefore = (await f.vault.listKeys()).sort();
    const valuesBefore = await Promise.all(keysBefore.map((k) => f.vault.get(k)));
    const inv = await buildPanicInventory(f.deps);

    expect(JSON.stringify(inv)).not.toContain(SECRET);
    expect(JSON.stringify(inv)).not.toContain("s3cr3t");
    const keysAfter = (await f.vault.listKeys()).sort();
    expect(keysAfter).toEqual(keysBefore);
    expect(await Promise.all(keysAfter.map((k) => f.vault.get(k)))).toEqual(valuesBefore);
    expect(f.index.listLanPeers()).toHaveLength(1);
  });

  test("absent signing pairs are not created by the inventory", async () => {
    const f = fixture();
    await buildPanicInventory(f.deps);
    expect(await f.vault.listKeys()).toEqual([]);
  });
});

function hasCredential(id: string): boolean {
  return ROTATION_TABLE[id]?.credential !== NO_CREDENTIAL;
}
