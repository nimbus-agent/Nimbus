import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  GOOGLE_OAUTH_CLIENT_ID_HELP,
  MICROSOFT_OAUTH_CLIENT_ID_HELP,
  NOTION_OAUTH_CLIENT_ID_HELP,
  SLACK_OAUTH_CLIENT_ID_HELP,
} from "../../../../src/auth/oauth-env-help-messages.ts";
import { Config } from "../../../../src/config.ts";
import type { ConnectorServiceId } from "../../../../src/connectors/connector-catalog.ts";
import type { LocalIndex } from "../../../../src/index/local-index.ts";
import { handleConnectorAuth } from "../../../../src/ipc/connector-rpc-handlers/auth.ts";
import type { ConnectorRpcHandlerContext } from "../../../../src/ipc/connector-rpc-handlers/context.ts";
import type { MockVault } from "../../../../src/vault/mock.ts";
import { freshDeps, makeCtx } from "./auth.test-helpers.ts";

function makeOAuthCtx(
  rec: Record<string, unknown>,
  vault: MockVault,
  localIndex: LocalIndex,
): ConnectorRpcHandlerContext {
  return {
    rec,
    vault,
    localIndex,
    openUrl: async (_url: string) => {
      throw new Error("openUrl: PKCE flow aborted in test");
    },
    syncScheduler: undefined,
    connectorMesh: undefined,
  };
}

/**
 * The `Config` fields the OAuth error paths below read. `Config` snapshots `NIMBUS_OAUTH_*` ONCE, at
 * import. A run from the repo root loads bunfig.toml's preload
 * (`scripts/test-preload/hermetic-credentials.ts`), which blanks them before that import — so there
 * the google "configured client id" pair, chosen only when `NIMBUS_OAUTH_GOOGLE_CLIENT_ID` was set,
 * never ran at all. A run that skips the preload (`bun test` from `packages/gateway`, where the root
 * bunfig.toml is not read) inherited the developer's shell instead, and failed onedrive/outlook on a
 * machine with `NIMBUS_OAUTH_MICROSOFT_CLIENT_ID` set. Each test now sets the values it depends on —
 * blank by default, saved before and restored after — so every case runs, and runs the same way,
 * whatever the working directory or the shell.
 */
type OAuthClientFields = {
  oauthGoogleClientId: string;
  oauthGoogleClientSecret: string;
  oauthMicrosoftClientId: string;
  oauthSlackClientId: string;
  oauthNotionClientId: string;
};
const mutableConfig = Config as unknown as OAuthClientFields;
const OAUTH_CLIENT_FIELDS = [
  "oauthGoogleClientId",
  "oauthGoogleClientSecret",
  "oauthMicrosoftClientId",
  "oauthSlackClientId",
  "oauthNotionClientId",
] as const;

describe("handleConnectorAuth — OAuth dispatch (error paths)", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;
  let saved: OAuthClientFields;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
    saved = {
      oauthGoogleClientId: mutableConfig.oauthGoogleClientId,
      oauthGoogleClientSecret: mutableConfig.oauthGoogleClientSecret,
      oauthMicrosoftClientId: mutableConfig.oauthMicrosoftClientId,
      oauthSlackClientId: mutableConfig.oauthSlackClientId,
      oauthNotionClientId: mutableConfig.oauthNotionClientId,
    };
    for (const field of OAUTH_CLIENT_FIELDS) mutableConfig[field] = "";
  });

  afterEach(() => {
    for (const field of OAUTH_CLIENT_FIELDS) mutableConfig[field] = saved[field];
    db.close();
  });

  // The provider's own help text, not just -32602: other refusals share that code (an unknown
  // service, a service with no auth flow), so the code alone cannot show WHICH guard fired.
  test("google_drive: missing NIMBUS_OAUTH_GOOGLE_CLIENT_ID throws -32602", async () => {
    const ctx = makeOAuthCtx({ service: "google_drive" }, vault, localIndex);
    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
      message: GOOGLE_OAUTH_CLIENT_ID_HELP,
    });
  });

  test("gmail: missing NIMBUS_OAUTH_GOOGLE_CLIENT_ID throws -32602", async () => {
    const ctx = makeOAuthCtx({ service: "gmail" }, vault, localIndex);
    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
      message: GOOGLE_OAUTH_CLIENT_ID_HELP,
    });
  });

  test("google_drive: a configured client id reaches runPKCEFlow (rejects — openUrl sentinel)", async () => {
    mutableConfig.oauthGoogleClientId = "fixture-google-client-id";
    const ctx = makeOAuthCtx({ service: "google_drive" }, vault, localIndex);
    await expect(handleConnectorAuth(ctx)).rejects.toThrow("openUrl: PKCE flow aborted in test");
  });

  test("gmail: a configured client id reaches runPKCEFlow (rejects — openUrl sentinel)", async () => {
    mutableConfig.oauthGoogleClientId = "fixture-google-client-id";
    const ctx = makeOAuthCtx({ service: "gmail" }, vault, localIndex);
    await expect(handleConnectorAuth(ctx)).rejects.toThrow("openUrl: PKCE flow aborted in test");
  });

  // Each service needs its provider's client-id env var; absent it, auth is a -32602 carrying that
  // provider's help text.
  test.each([
    ["onedrive", "NIMBUS_OAUTH_MICROSOFT_CLIENT_ID", MICROSOFT_OAUTH_CLIENT_ID_HELP],
    ["outlook", "NIMBUS_OAUTH_MICROSOFT_CLIENT_ID", MICROSOFT_OAUTH_CLIENT_ID_HELP],
    ["slack", "NIMBUS_OAUTH_SLACK_CLIENT_ID", SLACK_OAUTH_CLIENT_ID_HELP],
    ["notion", "NIMBUS_OAUTH_NOTION_CLIENT_ID", NOTION_OAUTH_CLIENT_ID_HELP],
  ])("%s: missing %s throws -32602", async (service, _envVar, help) => {
    const ctx = makeOAuthCtx({ service }, vault, localIndex);
    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({
      rpcCode: -32602,
      message: help,
    });
  });
});

describe("handleConnectorAuth — unknown service name", () => {
  let db: Database;
  let vault: MockVault;
  let localIndex: LocalIndex;

  beforeEach(() => {
    ({ db, vault, localIndex } = freshDeps());
  });

  afterEach(() => {
    db.close();
  });

  test("unknown service id throws ConnectorRpcError -32602", async () => {
    const ctx = makeCtx({ service: "totally_unknown_service_xyz" }, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("missing service field throws ConnectorRpcError -32602", async () => {
    const ctx = makeCtx({}, vault, localIndex);

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });

  test("undefined rec throws ConnectorRpcError -32602", async () => {
    const ctx: ConnectorRpcHandlerContext = {
      rec: undefined,
      vault,
      localIndex,
      openUrl: async (_url: string) => {
        throw new Error("openUrl must not be called");
      },
      syncScheduler: undefined,
      connectorMesh: undefined,
    };

    await expect(handleConnectorAuth(ctx)).rejects.toMatchObject({ rpcCode: -32602 });
  });
});

describe("credential probe egress (I29 — connector.credentialProbe)", () => {
  function probeRows(db: Database): Array<{ destination: string; method: string }> {
    return db
      .query<{ destination: string; method: string }, []>(
        "SELECT destination, method FROM egress_ledger WHERE method = 'connector.credentialProbe'",
      )
      .all();
  }

  test("github: one sync row naming the service is appended BEFORE the probe request", async () => {
    const { db, vault, localIndex } = freshDeps();
    let rowsWhenProbed = -1;
    const ctx = {
      ...makeCtx({ service: "github", token: "ghp_fixture" }, vault, localIndex),
      runCredentialProbe: async () => {
        rowsWhenProbed = probeRows(db).length;
        return { kind: "valid" as const, scopes: ["repo", "read:org"] };
      },
    };
    const hit = await handleConnectorAuth(ctx);
    expect(rowsWhenProbed).toBe(1);
    expect(probeRows(db)).toEqual([{ destination: "github", method: "connector.credentialProbe" }]);
    expect((hit.value as { scopesGranted: string[] }).scopesGranted).toEqual(["repo", "read:org"]);
    db.close();
  });

  test("an append failure aborts: the probe never runs and nothing is stored", async () => {
    const { db, vault, localIndex } = freshDeps();
    let probed = false;
    const ctx = {
      ...makeCtx({ service: "github", token: "ghp_fixture" }, vault, localIndex),
      appendProbeEgress: (_id: ConnectorServiceId): void => {
        throw new Error("ledger unavailable");
      },
      runCredentialProbe: async () => {
        probed = true;
        return { kind: "valid" as const };
      },
    };
    await expect(handleConnectorAuth(ctx)).rejects.toThrow(/ledger unavailable/);
    expect(probed).toBe(false);
    expect(await vault.get("github.pat")).toBeNull();
    db.close();
  });

  test("a service with no probe appends nothing (aws makes no probe request)", async () => {
    const { db, vault, localIndex } = freshDeps();
    await handleConnectorAuth(makeCtx({ service: "aws", profile: "dev" }, vault, localIndex));
    expect(probeRows(db)).toEqual([]);
    db.close();
  });
});
