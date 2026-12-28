// Which request fields a sign-in handler reads its token from, and which it must not.
import { describe, expect, test } from "bun:test";
import type { ConnectorServiceId } from "../../connectors/connector-catalog.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { refusal, setupConnectorAuthTests } from "./testing/auth.test-helpers.ts";

const fixture = setupConnectorAuthTests();
const { ctxFor, recordingCtx } = fixture;

/**
 * Request fields that some OTHER `connector.auth` path reads a credential from (linear's and
 * datadog's `apiKey`, the Atlassian parser's `apiToken`, datadog's `appKey`, azure's
 * `clientSecret`, aws's `secretAccessKey`), plus obvious spellings that no handler reads today.
 * A token reader given its token ONLY under these must refuse. The alias lists are shared data now:
 * `PAT_TOKEN_FIELDS` feeds eleven handlers, the three token-only ones through their specs. One added
 * alias would therefore widen what every one of them accepts as the credential, and the precedence
 * tests below pin only the aliases a reader DOES accept.
 */
const NON_TOKEN_FIELDS = [
  "apiKey",
  "apiToken",
  "appKey",
  "clientSecret",
  "secretAccessKey",
  "pat",
  "api_key",
  "api_token",
  "accessToken",
  "authToken",
  "botToken",
  "appPassword",
  "password",
] as const;

/** Every {@link NON_TOKEN_FIELDS} entry that is not one of `ownAliases`, each set to a usable token. */
function tokensOnlyUnder(ownAliases: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    NON_TOKEN_FIELDS.filter((f) => !ownAliases.includes(f)).map((f) => [f, `tok-${f}`]),
  );
}

describe("PAT handlers — the exact Vault plan, then the shared registration tail", () => {
  /** Every handler that reads its token as `personalAccessToken ?? token`, minus the token. */
  const PAT_READERS: ReadonlyArray<{
    readonly service: ConnectorServiceId;
    readonly fields: Record<string, unknown>;
    readonly tokenKey: string;
    readonly missing: string;
  }> = [
    {
      service: "github",
      fields: {},
      tokenKey: "github.pat",
      missing: "Missing personalAccessToken for github",
    },
    {
      service: "gitlab",
      fields: {},
      tokenKey: "gitlab.pat",
      missing: "Missing personalAccessToken for gitlab",
    },
    {
      service: "discord",
      fields: { discordOptIn: true },
      tokenKey: "discord.bot_token",
      missing: "Missing bot token for discord",
    },
    {
      service: "grafana",
      fields: { apiBaseUrl: "https://g.example" },
      tokenKey: "grafana.api_token",
      missing: "Grafana requires an API token (connector.auth grafana --token …)",
    },
    {
      service: "sentry",
      fields: { orgSlug: "o" },
      tokenKey: "sentry.auth_token",
      missing:
        "Sentry requires auth token and org slug (connector.auth sentry --token … --sentry-org …)",
    },
    {
      service: "newrelic",
      fields: {},
      tokenKey: "newrelic.api_key",
      missing: "New Relic requires a user API key (connector.auth newrelic --token …)",
    },
    {
      service: "jenkins",
      fields: { apiBaseUrl: "https://ci.example", username: "u" },
      tokenKey: "jenkins.api_token",
      missing: "Jenkins requires --token <api_token>",
    },
    {
      service: "bitbucket",
      fields: { username: "u" },
      tokenKey: "bitbucket.api_token",
      missing: "Missing API token for bitbucket (use token field)",
    },
  ];

  for (const { service, fields, tokenKey, missing } of PAT_READERS) {
    test(`${service}: reads its token as personalAccessToken ?? token`, async () => {
      const preferred: string[] = [];
      await handleConnectorAuth(
        recordingCtx(service, { ...fields, personalAccessToken: "first", token: "2nd" }, preferred),
      );
      expect(preferred).toContain(`write:${tokenKey}=first`);
      expect(preferred.some((op) => op.endsWith("=2nd"))).toBe(false);

      const nullSkipped: string[] = [];
      await handleConnectorAuth(
        recordingCtx(service, { ...fields, personalAccessToken: null, token: "2nd" }, nullSkipped),
      );
      expect(nullSkipped).toContain(`write:${tokenKey}=2nd`);

      // A preferred field that is set but unusable is refused before any probe or write, even
      // with a usable alias: `??` skips only null/undefined. `""` separates it from `||`, which
      // would skip it, and `42` from a reader that skips any non-string.
      for (const unusable of ["   ", "", 42]) {
        const blank: string[] = [];
        const err = await refusal(
          recordingCtx(service, { ...fields, personalAccessToken: unusable, token: "2nd" }, blank),
        );
        expect(err).toBeInstanceOf(ConnectorRpcError);
        expect(err).toMatchObject({ rpcCode: -32602, message: missing });
        expect(blank).toEqual([]);
      }
    });

    test(`${service}: reads its token from no field but personalAccessToken or token`, async () => {
      const decoys = tokensOnlyUnder(["personalAccessToken", "token"]);
      const refused: string[] = [];
      const err = await refusal(recordingCtx(service, { ...decoys, ...fields }, refused));
      expect(err).toBeInstanceOf(ConnectorRpcError);
      expect(err).toMatchObject({ rpcCode: -32602, message: missing });
      expect(refused).toEqual([]);

      // Positive control: the same request plus `token`, the LAST alias, stores that value and no
      // decoy. That also catches a field slotted in AHEAD of `token`, not only one appended after it.
      const accepted: string[] = [];
      await handleConnectorAuth(
        recordingCtx(service, { ...decoys, ...fields, token: "real" }, accepted),
      );
      expect(accepted).toContain(`write:${tokenKey}=real`);
      expect(accepted.some((op) => op.includes("=tok-"))).toBe(false);
    });
  }
});

describe("token-only connectors (linear, circleci, pagerduty) — reading the token", () => {
  const TOKEN_ONLY: ReadonlyArray<{
    readonly service: ConnectorServiceId;
    readonly fields: readonly string[];
    readonly key: string;
    readonly missing: string;
  }> = [
    {
      service: "linear",
      fields: ["personalAccessToken", "token", "apiKey"],
      key: "linear.api_key",
      missing: "Missing API key for linear",
    },
    {
      service: "circleci",
      fields: ["personalAccessToken", "token"],
      key: "circleci.api_token",
      missing: "Missing API token for circleci",
    },
    {
      service: "pagerduty",
      fields: ["personalAccessToken", "token"],
      key: "pagerduty.api_token",
      missing: "Missing API token for pagerduty",
    },
  ];

  /** Vault writes in order, with no probe seam that could be reached unnoticed. */
  function tokenCtx(
    service: ConnectorServiceId,
    fields: Record<string, unknown>,
    writes: string[],
  ): ConnectorRpcHandlerContext {
    const inner = createMockVault();
    return {
      ...ctxFor(service),
      rec: { service, ...fields },
      vault: {
        get: (key) => inner.get(key),
        listKeys: (prefix) => inner.listKeys(prefix),
        delete: (key) => inner.delete(key),
        set: async (key, value) => {
          writes.push(`${key}=${value}`);
          await inner.set(key, value);
        },
      },
      runCredentialProbe: async () => {
        throw new Error(`a token-only connector (${service}) must not probe`);
      },
      appendProbeEgress: () => {
        throw new Error(`a token-only connector (${service}) must not append probe egress`);
      },
    };
  }

  async function refusalMessage(ctx: ConnectorRpcHandlerContext): Promise<unknown> {
    try {
      await handleConnectorAuth(ctx);
    } catch (e) {
      expect(e).toBeInstanceOf(ConnectorRpcError);
      expect((e as InstanceType<typeof ConnectorRpcError>).rpcCode).toBe(-32602);
      return (e as Error).message;
    }
    throw new Error("expected connector.auth to refuse");
  }

  for (const { service, fields, key, missing } of TOKEN_ONLY) {
    test(`${service}: each alias is read, and an earlier alias wins over every later one`, async () => {
      for (let i = 0; i < fields.length; i++) {
        const writes: string[] = [];
        const rec = Object.fromEntries(fields.slice(i).map((f) => [f, `from-${f}`]));
        await handleConnectorAuth(tokenCtx(service, rec, writes));
        expect(writes).toEqual([`${key}=from-${fields[i]}`]);
      }
      // The positive control for every refusal below: a successful auth DOES land a row where
      // `loadRegisteredIds` looks, so its `[]` there is an observation, not an empty query.
      expect(loadRegisteredIds()).toEqual([service]);
    });

    test(`${service}: a blank, empty or non-string preferred alias is refused, not skipped (a \`??\` chain)`, async () => {
      for (const unusable of ["   ", "", 42]) {
        const writes: string[] = [];
        const rec = { [fields[0] as string]: unusable, [fields.at(-1) as string]: "later" };
        expect(await refusalMessage(tokenCtx(service, rec, writes))).toBe(missing);
        expect(writes).toEqual([]);
      }
      expect(loadRegisteredIds()).toEqual([]);
    });

    test(`${service}: a null preferred alias is skipped, as \`??\` skips it`, async () => {
      const writes: string[] = [];
      const rec = { [fields[0] as string]: null, [fields.at(-1) as string]: "later" };
      await handleConnectorAuth(tokenCtx(service, rec, writes));
      expect(writes).toEqual([`${key}=later`]);
    });

    test(`${service}: a missing or non-string token is refused with its own message`, async () => {
      for (const rec of [{}, { [fields[0] as string]: 42 }]) {
        const writes: string[] = [];
        expect(await refusalMessage(tokenCtx(service, rec, writes))).toBe(missing);
        expect(writes).toEqual([]);
      }
      expect(loadRegisteredIds()).toEqual([]);
    });

    test(`${service}: reads its token from no field but its own aliases`, async () => {
      const decoys = tokensOnlyUnder(fields);
      const refused: string[] = [];
      expect(await refusalMessage(tokenCtx(service, decoys, refused))).toBe(missing);
      expect(refused).toEqual([]);
      expect(loadRegisteredIds()).toEqual([]);

      // Positive control: the same request plus its LAST alias stores that value and no decoy.
      const accepted: string[] = [];
      const lastAlias = fields.at(-1) as string;
      await handleConnectorAuth(tokenCtx(service, { ...decoys, [lastAlias]: "real" }, accepted));
      expect(accepted).toEqual([`${key}=real`]);
    });
  }

  test("pagerduty: fromEmail is stored AFTER the token as pagerduty.from_email (trimmed)", async () => {
    const writes: string[] = [];
    await handleConnectorAuth(
      tokenCtx("pagerduty", { token: "t", fromEmail: "  oncall@example.com " }, writes),
    );
    expect(writes).toEqual(["pagerduty.api_token=t", "pagerduty.from_email=oncall@example.com"]);
    expect(loadRegisteredIds()).toEqual(["pagerduty"]);
  });

  test("pagerduty: a malformed fromEmail is refused BEFORE the token is stored", async () => {
    for (const bad of ["nope", "a@b", "a b@c.co", "a@@b.co"]) {
      const writes: string[] = [];
      expect(
        await refusalMessage(tokenCtx("pagerduty", { token: "t", fromEmail: bad }, writes)),
        bad,
      ).toBe("pagerduty fromEmail must be the e-mail address of a valid PagerDuty user");
      expect(writes, bad).toEqual([]);
    }
    expect(loadRegisteredIds()).toEqual([]);
  });

  test("pagerduty: no fromEmail stores the token alone (reads work, writes are not offered)", async () => {
    const writes: string[] = [];
    await handleConnectorAuth(tokenCtx("pagerduty", { token: "t", fromEmail: "   " }, writes));
    expect(writes).toEqual(["pagerduty.api_token=t"]);
  });

  test("pagerduty: a stored credential retires the running slot; a refused one stops nothing", async () => {
    let restarts = 0;
    const mesh = {
      restartPagerduty: () => {
        restarts += 1;
      },
    } as unknown as ConnectorRpcHandlerContext["connectorMesh"];
    const withMesh = (fields: Record<string, unknown>): ConnectorRpcHandlerContext => ({
      ...tokenCtx("pagerduty", fields, []),
      connectorMesh: mesh,
    });
    expect(await refusalMessage(withMesh({ token: "t", fromEmail: "not-an-email" }))).toBeDefined();
    expect(await refusalMessage(withMesh({}))).toBe("Missing API token for pagerduty");
    expect(restarts).toBe(0);
    await handleConnectorAuth(withMesh({ token: "t", fromEmail: "oncall@example.com" }));
    expect(restarts).toBe(1);
  });

  /** Service ids with a scheduler row in this test's index — a refusal must register none. */
  function loadRegisteredIds(): string[] {
    return fixture.db
      .query<{ service_id: string }, []>("SELECT service_id FROM scheduler_state")
      .all()
      .map((r) => r.service_id);
  }
});
