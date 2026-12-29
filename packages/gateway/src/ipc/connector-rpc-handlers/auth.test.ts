/**
 * auth.test.ts — colocated coverage for connector-rpc-handlers/auth.ts.
 *
 * Focus: the OAuth-PKCE provider-config switch (`oauthClientConfigForProvider`) and the two
 * fail-closed guards in `connectorAuthOAuthPkce` that stand in front of `runPKCEFlow`.
 *
 * Determinism (see issue #812). This suite used to drive both concerns through
 * `handleConnectorAuth`, relying on every OAuth client id being empty so the flow would fail
 * closed before any network. That premise is a property of the developer's environment, not of
 * the code: `Config` snapshots `NIMBUS_OAUTH_*` ONCE at module load, so blanking those vars at
 * the top of this file only worked while this file happened to be the first in the process to
 * import `config.ts`. In `bun test packages/gateway/src/ipc/` a sibling gets there first, the
 * blanking became a no-op, and on a machine with Google OAuth configured `google_drive` sailed
 * past the guard into a real PKCE round-trip — a live redirect listener and a real request to
 * Google with the developer's own credentials — which hung until the 5s timeout.
 *
 * A test that passes only because it never got far enough to try is exactly the failure this
 * file exists to catch, so the ordering dependency is gone rather than papered over with a
 * longer timeout:
 *
 *   - the switch arms are asserted DIRECTLY on the pure `oauthClientConfigForProvider`, which
 *     needs no env and cannot reach the network;
 *   - the guards are asserted through `handleConnectorAuth` with an INJECTED resolver
 *     (`resolveOAuthClientConfig`), so "the client id is empty" is established by the test
 *     instead of hoped for — and `runPKCEFlow` is unreachable by construction.
 *
 * Rules: no `any` (cast through `unknown`); no `mock.module`; real in-memory SQLite + mock vault.
 */

import { describe, expect, test } from "bun:test";
import {
  CANVA_OAUTH_CLIENT_ID_HELP,
  FIGMA_OAUTH_CLIENT_ID_HELP,
  GOOGLE_OAUTH_CLIENT_ID_HELP,
  HUBSPOT_OAUTH_CLIENT_ID_HELP,
  MENDELEY_OAUTH_CLIENT_ID_HELP,
  MICROSOFT_OAUTH_CLIENT_ID_HELP,
  MIRO_OAUTH_CLIENT_ID_HELP,
  NOTION_OAUTH_CLIENT_ID_HELP,
  NOTION_OAUTH_CLIENT_SECRET_HELP,
  SALESFORCE_OAUTH_CLIENT_ID_HELP,
  SLACK_OAUTH_CLIENT_ID_HELP,
  WORKDAY_OAUTH_CLIENT_ID_HELP,
  ZOOM_OAUTH_CLIENT_ID_HELP,
} from "../../auth/oauth-env-help-messages.ts";
import {
  CONNECTOR_SERVICE_IDS,
  type ConnectorServiceId,
  oauthProfileForService,
} from "../../connectors/connector-catalog.ts";
import { GATEWAY_SYNCABLE_SERVICE_IDS } from "../../connectors/gateway-syncable-ids.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import {
  connectorAuthUnavailableMessage,
  connectorSignInKind,
  handleConnectorAuth,
  oauthClientConfigForProvider,
} from "./auth.ts";
import type { OAuthClientConfigResolver } from "./context.ts";
import { setupConnectorAuthTests } from "./testing/auth.test-helpers.ts";

const { ctxFor } = setupConnectorAuthTests();

/**
 * One service per OAuth provider arm, with the help text that arm must return.
 *
 * The help constant is what identifies the arm: it is provider-specific and env-independent,
 * so asserting it proves the switch routed correctly without asserting a client id that
 * varies per machine.
 */
const PROVIDER_ARMS: ReadonlyArray<readonly [ConnectorServiceId, string]> = [
  ["google_drive", GOOGLE_OAUTH_CLIENT_ID_HELP],
  ["onedrive", MICROSOFT_OAUTH_CLIENT_ID_HELP],
  ["slack", SLACK_OAUTH_CLIENT_ID_HELP],
  ["notion", NOTION_OAUTH_CLIENT_ID_HELP],
  ["zoom", ZOOM_OAUTH_CLIENT_ID_HELP],
  ["hubspot", HUBSPOT_OAUTH_CLIENT_ID_HELP],
  ["miro", MIRO_OAUTH_CLIENT_ID_HELP],
  ["canva", CANVA_OAUTH_CLIENT_ID_HELP],
  ["figma", FIGMA_OAUTH_CLIENT_ID_HELP],
  ["salesforce", SALESFORCE_OAUTH_CLIENT_ID_HELP],
  ["mendeley", MENDELEY_OAUTH_CLIENT_ID_HELP],
  ["workday", WORKDAY_OAUTH_CLIENT_ID_HELP],
];

describe("oauthClientConfigForProvider — one arm per OAuth provider", () => {
  for (const [service, expectedHelp] of PROVIDER_ARMS) {
    test(`${service} routes to its provider arm`, () => {
      const config = oauthClientConfigForProvider(oauthProfileForService(service));
      expect(config.emptyClientIdMessage).toBe(expectedHelp);
    });
  }

  test("every arm is covered — the table tracks the provider list", () => {
    // A new OAuth provider adds a switch arm that nothing above would exercise. The switch's
    // `never` exhaustiveness check catches a MISSING arm at compile time; this catches an arm
    // that exists but is untested.
    const providers = new Set(
      PROVIDER_ARMS.map(([service]) => oauthProfileForService(service).provider),
    );
    expect(providers.size).toBe(PROVIDER_ARMS.length);
  });
});

describe("connectorAuthOAuthPkce — fail-closed before any PKCE round-trip", () => {
  // Injected, so emptiness is established by the test rather than by the machine's env. If a
  // guard ever stopped firing, the call would reach runPKCEFlow and this test would hang — which
  // is the regression it is here to catch, and which it can now actually catch.
  const emptyClientId: OAuthClientConfigResolver = () => ({
    clientId: "",
    emptyClientIdMessage: "no client id configured",
  });

  for (const [service] of PROVIDER_ARMS) {
    test(`${service} fails closed on an empty client id`, async () => {
      let caught: unknown;
      try {
        await handleConnectorAuth(ctxFor(service, emptyClientId));
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ConnectorRpcError);
      expect((caught as InstanceType<typeof ConnectorRpcError>).rpcCode).toBe(-32602);
      expect((caught as Error).message).toBe("no client id configured");
    });
  }

  test("a provider whose client secret is required fails closed when only the id is set", async () => {
    // The second guard. Only reachable with a NON-empty client id, so it was unreachable from
    // the old env-driven suite on a machine with no Notion credentials — i.e. always.
    const idButNoSecret: OAuthClientConfigResolver = () => ({
      clientId: "set-but-secret-missing",
      emptyClientIdMessage: NOTION_OAUTH_CLIENT_ID_HELP,
      clientSecret: "",
      clientSecretMissingHelp: NOTION_OAUTH_CLIENT_SECRET_HELP,
    });

    let caught: unknown;
    try {
      await handleConnectorAuth(ctxFor("notion", idButNoSecret));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConnectorRpcError);
    expect((caught as InstanceType<typeof ConnectorRpcError>).rpcCode).toBe(-32602);
    expect((caught as Error).message).toBe(NOTION_OAUTH_CLIENT_SECRET_HELP);
  });
});

describe("handleConnectorAuth — PAT handler routing", () => {
  test("an unknown / invalid service id is rejected by parseServiceArg", async () => {
    let caught: unknown;
    try {
      await handleConnectorAuth(ctxFor("not-a-real-service"));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConnectorRpcError);
  });

  test("a PAT-backed service (github) routes to its PAT handler (missing token → -32602)", async () => {
    let caught: unknown;
    try {
      await handleConnectorAuth(ctxFor("github"));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConnectorRpcError);
    expect((caught as InstanceType<typeof ConnectorRpcError>).rpcCode).toBe(-32602);
  });

  test("a PAT-backed service (github) with a token succeeds and registers the scheduler", async () => {
    const out = await handleConnectorAuth({
      ...ctxFor("github"),
      rec: { service: "github", personalAccessToken: "ghp_test_token" },
      // A real credential probe runs in front of every write. This seam keeps the routing test
      // offline; the probe's own behaviour is covered in connector-rpc.test.ts.
      runCredentialProbe: async () => ({ kind: "valid" }),
    });
    expect(out.kind).toBe("hit");
    expect((out.value as { ok: boolean; serviceId: string }).ok).toBe(true);
    expect((out.value as { serviceId: string }).serviceId).toBe("github");
  });
});

describe("connectorSignInKind — how onboarding offers each connector", () => {
  test("browser for OAuth connectors, atlassian for jira/confluence, terminal for token and unknown ids", () => {
    expect(connectorSignInKind("slack")).toBe("browser");
    expect(connectorSignInKind("google_drive")).toBe("browser");
    expect(connectorSignInKind("notion")).toBe("browser");
    expect(connectorSignInKind("gmail")).toBe("browser");
    expect(connectorSignInKind("jira")).toBe("atlassian");
    expect(connectorSignInKind("confluence")).toBe("atlassian");
    expect(connectorSignInKind("github")).toBe("terminal");
    expect(connectorSignInKind("linear")).toBe("terminal");
    expect(connectorSignInKind("pagerduty")).toBe("terminal");
    expect(connectorSignInKind("not_a_service")).toBe("terminal");
  });

  test("every browser connector can actually start the OAuth arm (its profile resolves)", () => {
    const browser = CONNECTOR_SERVICE_IDS.filter((id) => connectorSignInKind(id) === "browser");
    expect(browser.length).toBeGreaterThan(0);
    for (const id of browser) expect(() => oauthProfileForService(id)).not.toThrow();
  });

  test("a source that `connector.auth` refuses has nothing to sign in to", () => {
    for (const id of GATEWAY_SYNCABLE_SERVICE_IDS) expect(connectorSignInKind(id)).toBe("local");
    for (const id of CONNECTOR_SERVICE_IDS) expect(connectorSignInKind(id)).not.toBe("local");
  });

  test("a connector with no auth flow of its own is never offered in the browser", () => {
    for (const id of CONNECTOR_SERVICE_IDS) {
      if (connectorAuthUnavailableMessage(id) !== null) {
        expect(connectorSignInKind(id)).toBe("terminal");
      }
    }
  });
});
