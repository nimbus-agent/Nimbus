/**
 * auth.unavailable.test.ts — the refusal a service with no `connector.auth` flow gets (#1531),
 * split out of `auth.test.ts` to keep that file from growing.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CONNECTOR_SERVICE_IDS,
  credentialsReusedFrom,
  oauthProfileForService,
} from "../../connectors/connector-catalog.ts";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../../connectors/connector-secrets-manifest.ts";
import {
  isRetiredConnector,
  RETIRED_CONNECTOR_REASON,
} from "../../connectors/retired-connectors.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { connectorAuthUnavailableMessage, handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";

let db: Database;
let localIndex: LocalIndex;
let vault: NimbusVault;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
  vault = createMockVault();
});

afterEach(() => {
  db.close();
});

function ctxFor(service: string): ConnectorRpcHandlerContext {
  return {
    rec: { service },
    vault,
    localIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: undefined,
  };
}

describe("handleConnectorAuth — a service with no auth flow refuses usefully (#1531)", () => {
  /** A context whose browser opener fails the test if the handler ever reaches the OAuth path. */
  function refusingCtx(service: string): ConnectorRpcHandlerContext {
    return {
      ...ctxFor(service),
      rec: { service, personalAccessToken: "ignored-token" },
      openUrl: async () => {
        throw new Error(`OAuth was attempted for ${service}`);
      },
    };
  }

  async function refusalFor(service: string): Promise<InstanceType<typeof ConnectorRpcError>> {
    let caught: unknown;
    try {
      await handleConnectorAuth(refusingCtx(service));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConnectorRpcError);
    return caught as InstanceType<typeof ConnectorRpcError>;
  }

  test("the services the issue reproduced get a -32602 naming every `nimbus vault set` key", async () => {
    for (const service of [
      "stripe",
      "vercel",
      "elasticsearch",
      "localdb",
      "great_expectations",
    ] as const) {
      const err = await refusalFor(service);
      expect(err.rpcCode).toBe(-32602);
      expect(err.message).not.toContain("oauthProfileForService");
      for (const key of CONNECTOR_VAULT_SECRET_KEYS[service]) {
        expect(err.message).toContain(`nimbus vault set ${key}`);
      }
      // The refusal must happen before anything is stored.
      expect(await vault.listKeys(`${service}.`)).toEqual([]);
    }
  });

  test("a retired connector answers with why it was retired, and stores nothing", async () => {
    const err = await refusalFor("google_photos");
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).toBe(RETIRED_CONNECTOR_REASON.google_photos);
    expect(await vault.listKeys()).toEqual([]);
  });

  test("a service that syncs with another service's credential names that service", async () => {
    expect((await refusalFor("bigquery")).message).toContain("nimbus connector auth gcp");
    expect((await refusalFor("github_actions")).message).toContain("nimbus connector auth github");
    expect((await refusalFor("athena")).message).toContain("nimbus connector auth aws");
  });

  test("across the whole catalog, no refusal points back at the command that just failed", () => {
    // A retired connector's refusal is its reason: there is nothing left to set up.
    for (const id of CONNECTOR_SERVICE_IDS.filter((s) => !isRetiredConnector(s))) {
      const message = connectorAuthUnavailableMessage(id);
      if (message === null) continue;
      expect(message).not.toContain(`connector auth ${id}\``);
      expect(message).not.toContain(`connector.auth ${id}`);
      if (credentialsReusedFrom(id) === undefined) {
        // Every vault-set refusal names a command per manifest key, so none can be a dead end.
        const keys: readonly string[] = CONNECTOR_VAULT_SECRET_KEYS[id];
        expect(keys.length).toBeGreaterThan(0);
        for (const key of keys) expect(message).toContain(`nimbus vault set ${key}`);
      }
    }
  });

  test("services that DO have a flow are untouched: a PAT handler or an OAuth profile gets no refusal", () => {
    for (const id of ["github", "jira", "aws", "google_drive", "notion", "slack"] as const) {
      expect(connectorAuthUnavailableMessage(id)).toBeNull();
    }
  });

  test("the OAuth-unsupported error no longer tells the user to run connector.auth", () => {
    expect(() => oauthProfileForService("stripe")).toThrow("does not use OAuth");
    try {
      oauthProfileForService("stripe");
    } catch (e) {
      expect(String(e)).not.toContain("connector.auth");
    }
  });
});
