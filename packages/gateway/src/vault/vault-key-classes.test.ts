import { expect, test } from "bun:test";

import { CHATOPS_CHANNEL_SALT } from "../chatops/channel-salt.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { SHARED_CREDENTIAL_SERVICES } from "../connectors/connector-vault.ts";
import { RECOVERY_SEED_VAULT_KEY } from "../db/recovery-seed.ts";
import {
  PUBLISHER_KEY_FP_VAULT_PREFIX,
  PUBLISHER_KEY_VAULT_PREFIX,
} from "../extensions/publisher-keys.ts";
import { FEDERATION_IDENTITY_VAULT_KEY } from "../federation/federation-identity.ts";
import { HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY } from "../ipc/http-auth.ts";
import { POLICY_SIGNING_PRIVKEY, POLICY_SIGNING_PUBKEY } from "../policy/anchor-keypair.ts";
import { SHARE_SIGNING_PRIVKEY, SHARE_SIGNING_PUBKEY } from "../share/share-keypair.ts";
import { toolCredentialKey } from "../toolgen/toolgen-credentials.ts";
import {
  TOOLGEN_SIGNING_KEY_PREFIX,
  TOOLGEN_SIGNING_PRIVKEY,
  TOOLGEN_SIGNING_PUBKEY,
} from "../toolgen/toolgen-keypair.ts";
import {
  authTargetFor,
  authTargetsFor,
  classifyVaultKey,
  connectorsForVaultKeys,
} from "./vault-key-classes.ts";

test("every gateway-own key constant has a regenerate group", () => {
  for (const [k, g] of [
    [POLICY_SIGNING_PRIVKEY, "policy"],
    [POLICY_SIGNING_PUBKEY, "policy"],
    [SHARE_SIGNING_PRIVKEY, "share"],
    [SHARE_SIGNING_PUBKEY, "share"],
    [TOOLGEN_SIGNING_PRIVKEY, "toolgen"],
    [TOOLGEN_SIGNING_PUBKEY, "toolgen"],
    [FEDERATION_IDENTITY_VAULT_KEY, "federation"],
    [CHATOPS_CHANNEL_SALT, "chatops"],
    [RECOVERY_SEED_VAULT_KEY, "backup"],
  ] as const) {
    expect(classifyVaultKey(k)).toEqual({ kind: "regenerate", group: g });
  }
});

test("publisher keys are reinstall with the publisher id", () => {
  expect(classifyVaultKey(`${PUBLISHER_KEY_VAULT_PREFIX}acme`)).toEqual({
    kind: "reinstall",
    publisherId: "acme",
  });
  expect(classifyVaultKey(`${PUBLISHER_KEY_FP_VAULT_PREFIX}${"a".repeat(32)}.acme`)).toEqual({
    kind: "reinstall",
    publisherId: "acme",
  });
});

test("a dotted publisher id is kept whole in both forms", () => {
  expect(classifyVaultKey(`${PUBLISHER_KEY_FP_VAULT_PREFIX}${"a".repeat(32)}.com.acme`)).toEqual({
    kind: "reinstall",
    publisherId: "com.acme",
  });
  expect(classifyVaultKey(`${PUBLISHER_KEY_VAULT_PREFIX}com.acme`)).toEqual({
    kind: "reinstall",
    publisherId: "com.acme",
  });
});

test("every shared credential key fans out to its listed services", () => {
  for (const [key, services] of Object.entries(SHARED_CREDENTIAL_SERVICES)) {
    const got = connectorsForVaultKeys([key]);
    for (const s of services) expect(got).toContain(s);
  }
  expect(connectorsForVaultKeys(["google_gmail.oauth"])).toEqual(["gmail"]);
  expect(connectorsForVaultKeys(["onedrive.oauth"])).toEqual(["onedrive"]);
});

test("a key that only shares a gateway-own prefix is owner, never regenerate", () => {
  expect(classifyVaultKey("policy.signing.custom")).toEqual({ kind: "owner" });
  expect(classifyVaultKey("share.signing.extra")).toEqual({ kind: "owner" });
  expect(classifyVaultKey(`${TOOLGEN_SIGNING_KEY_PREFIX}other`)).toEqual({ kind: "owner" });
});

test("toolgen per-tool credentials are ephemeral, the signing pair is not", () => {
  expect(classifyVaultKey(toolCredentialKey("t1", "api.example.com"))).toEqual({
    kind: "ephemeral",
  });
});

test("unknown and connector keys are owner", () => {
  for (const k of ["something.new", "openai.api_key", HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY]) {
    expect(classifyVaultKey(k)).toEqual({ kind: "owner" });
  }
});

test("every CONNECTOR_VAULT_SECRET_KEYS key maps back to its service", () => {
  for (const [svc, keys] of Object.entries(CONNECTOR_VAULT_SECRET_KEYS)) {
    for (const k of keys as readonly string[]) {
      expect(connectorsForVaultKeys([k])).toContain(svc);
    }
  }
});

test("shared keys fan out", () => {
  expect(connectorsForVaultKeys([CONNECTOR_VAULT_SECRET_KEYS.github[0]])).toEqual([
    "github",
    "github_actions",
    "github_billing",
    "github_security",
    "supply_chain",
  ]);
  expect(connectorsForVaultKeys(["google.oauth"])).toEqual(
    [...(SHARED_CREDENTIAL_SERVICES["google.oauth"] ?? [])].sort(),
  );
  expect(connectorsForVaultKeys(["microsoft.oauth"])).toEqual(["onedrive", "outlook", "teams"]);
});

test("object-prototype names are not shared keys", () => {
  expect(connectorsForVaultKeys(["constructor", "toString"])).toEqual([]);
});

test("toolgen keys that are not the credential shape are owner", () => {
  for (const k of [
    "toolgen.x",
    "toolgen.",
    "toolgen..host",
    "toolgen.t1.",
    "toolgen.t 1.h",
    "toolgen.t1.a.b",
  ]) {
    expect(classifyVaultKey(k)).toEqual({ kind: "owner" });
  }
  expect(classifyVaultKey(`toolgen.${"a".repeat(65)}.h`)).toEqual({ kind: "owner" });
});

test("hosts with every escape character still classify as ephemeral", () => {
  for (const host of ["a_b-c.example.com", "localhost", "API.Example.COM"]) {
    expect(classifyVaultKey(toolCredentialKey("tool_1-x", host))).toEqual({ kind: "ephemeral" });
  }
});

test("publisher key edge cases are owner", () => {
  expect(classifyVaultKey(PUBLISHER_KEY_VAULT_PREFIX)).toEqual({ kind: "owner" });
  expect(classifyVaultKey(`${PUBLISHER_KEY_FP_VAULT_PREFIX}${"a".repeat(32)}.`)).toEqual({
    kind: "owner",
  });
  expect(classifyVaultKey(PUBLISHER_KEY_FP_VAULT_PREFIX)).toEqual({ kind: "owner" });
});

test("authTargetFor names the credential-owning service for a companion, the connector otherwise", () => {
  expect(authTargetFor("athena")).toBe("aws");
  expect(authTargetFor("github_actions")).toBe("github");
  expect(authTargetFor("github")).toBe("github");
  expect(authTargetFor("not-a-service")).toBe("not-a-service");
  expect(authTargetsFor(["github_billing", "github", "github_actions", "athena"])).toEqual([
    "aws",
    "github",
  ]);
});
