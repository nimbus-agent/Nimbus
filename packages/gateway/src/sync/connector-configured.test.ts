// packages/gateway/src/sync/connector-configured.test.ts
import { describe, expect, test } from "bun:test";

import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { teamVaultKey } from "../teamvault/team-vault-keys.ts";
import { createMockVault } from "../vault/mock.ts";
import { isConnectorConfigured } from "./connector-configured.ts";

/** `vault.get` calls the FULL key — the same shape `connector-secrets-manifest.ts` lists. */
function fakeVault(secrets: Record<string, string>) {
  return {
    async get(fullKey: string): Promise<string | null> {
      return secrets[fullKey] ?? null;
    },
  } as unknown as Parameters<typeof isConnectorConfigured>[0];
}

/** A Vault whose `.get` always throws — proves the fail-closed contract: no signal, no sync, no row. */
function throwingVault() {
  return {
    async get(_fullKey: string): Promise<string | null> {
      throw new Error("vault unavailable");
    },
  } as unknown as Parameters<typeof isConnectorConfigured>[0];
}

describe("isConnectorConfigured", () => {
  test("a service with none of its manifest keys set is not configured", async () => {
    expect(await isConnectorConfigured(fakeVault({}), "github")).toBe(false);
  });

  test("a service with its manifest key set is configured", async () => {
    expect(await isConnectorConfigured(fakeVault({ "github.pat": "t" }), "github")).toBe(true);
  });

  test("a blank (whitespace-only) secret is treated as absent", async () => {
    expect(await isConnectorConfigured(fakeVault({ "github.pat": "   " }), "github")).toBe(false);
  });

  test("a multi-key service is configured when ANY one of its keys is set", async () => {
    // slack: ["slack.oauth", "slack.bot_token", "slack.app_token"] — only one need be present.
    expect(await isConnectorConfigured(fakeVault({ "slack.bot_token": "t" }), "slack")).toBe(true);
  });

  test("a multi-key service with none of its keys set is not configured", async () => {
    expect(await isConnectorConfigured(fakeVault({}), "slack")).toBe(false);
  });

  test("a service id absent from the manifest entirely is treated as configured (no signal, no gate)", async () => {
    expect(await isConnectorConfigured(fakeVault({}), "filesystem")).toBe(true);
  });

  test("notion is configured via its single oauth key", async () => {
    expect(await isConnectorConfigured(fakeVault({ "notion.oauth": "t" }), "notion")).toBe(true);
    expect(await isConnectorConfigured(fakeVault({}), "notion")).toBe(false);
  });

  // --- Fix 1: the 13 empty-manifest syncables now have a REAL configured-check ---------------

  describe("google_drive/gmail/google_photos/google_meet — resolveGoogleOAuthVaultKey", () => {
    for (const serviceId of ["google_drive", "gmail", "google_photos", "google_meet"] as const) {
      test(`${serviceId} is NOT configured against an empty vault`, async () => {
        expect(await isConnectorConfigured(fakeVault({}), serviceId)).toBe(false);
      });
    }
    test("google_drive is configured via its own per-service key", async () => {
      expect(
        await isConnectorConfigured(fakeVault({ "google_drive.oauth": "t" }), "google_drive"),
      ).toBe(true);
    });
    test("gmail is configured via the shared google.oauth key", async () => {
      expect(await isConnectorConfigured(fakeVault({ "google.oauth": "t" }), "gmail")).toBe(true);
    });
    test("google_meet is configured via its own per-service key", async () => {
      expect(
        await isConnectorConfigured(fakeVault({ "google_meet.oauth": "t" }), "google_meet"),
      ).toBe(true);
    });
  });

  describe("google_calendar — its own per-service key ONLY", () => {
    test("is NOT configured against an empty vault", async () => {
      expect(await isConnectorConfigured(fakeVault({}), "google_calendar")).toBe(false);
    });
    test("is configured via google_calendar.oauth", async () => {
      expect(
        await isConnectorConfigured(fakeVault({ "google_calendar.oauth": "t" }), "google_calendar"),
      ).toBe(true);
    });
    test("is NOT configured by the shared google.oauth or another Google service's key", async () => {
      expect(
        await isConnectorConfigured(fakeVault({ "google.oauth": "t" }), "google_calendar"),
      ).toBe(false);
      expect(
        await isConnectorConfigured(fakeVault({ "google_gmail.oauth": "t" }), "google_calendar"),
      ).toBe(false);
      // control: the sibling still reads the shared key
      expect(await isConnectorConfigured(fakeVault({ "google.oauth": "t" }), "google_meet")).toBe(
        true,
      );
    });
  });

  describe("onedrive/outlook — the single shared microsoft.oauth key", () => {
    for (const serviceId of ["onedrive", "outlook"] as const) {
      test(`${serviceId} is NOT configured against an empty vault`, async () => {
        expect(await isConnectorConfigured(fakeVault({}), serviceId)).toBe(false);
      });
      test(`${serviceId} is configured once microsoft.oauth is set`, async () => {
        expect(await isConnectorConfigured(fakeVault({ "microsoft.oauth": "t" }), serviceId)).toBe(
          true,
        );
      });
    }
  });

  // teams-sync.ts syncs with `ctx.accessToken()` -> `getValidMicrosoftAccessToken` (the shared
  // `microsoft.oauth` key), which its manifest does not list: the manifest names only the bot keys.
  // Checked against the manifest alone, a Teams owner signed in through Microsoft OAuth read as
  // unconfigured, and a scheduler that skips unconfigured runs would never sync it.
  describe("teams — microsoft.oauth (what its sync reads) or its own bot keys", () => {
    test("teams is configured by microsoft.oauth alone", async () => {
      expect(await isConnectorConfigured(fakeVault({ "microsoft.oauth": "t" }), "teams")).toBe(
        true,
      );
    });
    test("teams is configured by its bot keys", async () => {
      expect(
        await isConnectorConfigured(
          fakeVault({ "teams.bot_app_id": "id", "teams.bot_app_password": "pw" }),
          "teams",
        ),
      ).toBe(true);
    });
    test("teams with neither microsoft.oauth nor a bot key is NOT configured", async () => {
      expect(await isConnectorConfigured(fakeVault({ "microsoft.oauth": "  " }), "teams")).toBe(
        false,
      );
    });
  });

  describe("github_actions — the same github.pat key github-actions-sync.ts reads", () => {
    test("NOT configured against an empty vault", async () => {
      expect(await isConnectorConfigured(fakeVault({}), "github_actions")).toBe(false);
    });
    test("configured once github.pat is set", async () => {
      expect(await isConnectorConfigured(fakeVault({ "github.pat": "t" }), "github_actions")).toBe(
        true,
      );
    });
  });

  describe("supply_chain — the github.pat key, and only for github.com (I70)", () => {
    const configured = (keys: Record<string, string>) =>
      isConnectorConfigured(fakeVault(keys), "supply_chain");
    test("configured with a github.com token only", async () => {
      expect(await configured({})).toBe(false);
      expect(await configured({ "github.pat": "t" })).toBe(true);
    });
    test("never with an Enterprise Server's token, nor when that address cannot be read", async () => {
      const enterprise = {
        "github.pat": "t",
        "github.api_base": "https://ghe.acme.example/api/v3",
      };
      expect(await configured(enterprise)).toBe(false);
      const vault = {
        ...fakeVault({ "github.pat": "t" }),
        probeReadable: async () => "unreadable" as const,
      };
      expect(await isConnectorConfigured(vault, "supply_chain")).toBe(false);
    });
    test("a keyring that could not say whether an address is stored counts as one that holds it", async () => {
      const asks = (nothing: boolean) =>
        isConnectorConfigured(
          { ...fakeVault({ "github.pat": "t" }), holdsNothing: async () => nothing },
          "supply_chain",
        );
      expect(await asks(true)).toBe(true);
      expect(await asks(false)).toBe(false);
    });
  });

  describe("bigquery/cloud_logging/vertex_ai — the shared gcp.* credential pair", () => {
    for (const serviceId of [
      "bigquery",
      "cloud_logging",
      "vertex_ai",
      "gcp_billing",
      "bigquery_jobs",
    ] as const) {
      test(`${serviceId} is NOT configured against an empty vault`, async () => {
        expect(await isConnectorConfigured(fakeVault({}), serviceId)).toBe(false);
      });
      test(`${serviceId} is NOT configured with only credentials_json_path (project_id missing)`, async () => {
        expect(
          await isConnectorConfigured(
            fakeVault({ "gcp.credentials_json_path": "/tmp/sa.json" }),
            serviceId,
          ),
        ).toBe(false);
      });
      test(`${serviceId} is NOT configured with only project_id (credentials_json_path missing)`, async () => {
        expect(await isConnectorConfigured(fakeVault({ "gcp.project_id": "p" }), serviceId)).toBe(
          false,
        );
      });
      test(`${serviceId} is NOT configured with only the optional gcp.region set`, async () => {
        expect(
          await isConnectorConfigured(fakeVault({ "gcp.region": "us-east1" }), serviceId),
        ).toBe(false);
      });
      test(`${serviceId} is configured once BOTH credentials_json_path and project_id are set`, async () => {
        expect(
          await isConnectorConfigured(
            fakeVault({ "gcp.credentials_json_path": "/tmp/sa.json", "gcp.project_id": "p" }),
            serviceId,
          ),
        ).toBe(true);
      });
    }

    test("bigquery is configured by a gcloud login + project, with no key file", async () => {
      const vault = createMockVault();
      await vault.set("gcp.auth_source", "gcloud");
      await vault.set("gcp.project_id", "acme-prod");
      expect(await isConnectorConfigured(vault, "bigquery")).toBe(true);
    });

    test("a gcloud login without a project is NOT configured", async () => {
      const vault = createMockVault();
      await vault.set("gcp.auth_source", "gcloud");
      expect(await isConnectorConfigured(vault, "bigquery")).toBe(false);
    });
  });

  test("okta_access needs the address and the token of the Okta connector", async () => {
    const both = { "okta.org_url": "https://acme.okta.com", "okta.token": "t" };
    expect(await isConnectorConfigured(fakeVault(both), "okta_access")).toBe(true);
    expect(
      await isConnectorConfigured(fakeVault({ ...both, "okta.token": " " }), "okta_access"),
    ).toBe(false);
    expect(await isConnectorConfigured(fakeVault({}), "okta_access")).toBe(false);
  });

  describe("athena/cloudwatch/sagemaker — the shared aws.* usable-credential formula", () => {
    for (const serviceId of [
      "athena",
      "cloudwatch",
      "sagemaker",
      "aws_billing",
      "aws_access",
    ] as const) {
      test(`${serviceId} is NOT configured against an empty vault`, async () => {
        expect(await isConnectorConfigured(fakeVault({}), serviceId)).toBe(false);
      });
      test(`${serviceId} is NOT configured with an access key but no secret/region/profile`, async () => {
        expect(
          await isConnectorConfigured(fakeVault({ "aws.access_key_id": "AKIA" }), serviceId),
        ).toBe(false);
      });
      test(`${serviceId} is configured via profile alone`, async () => {
        expect(
          await isConnectorConfigured(fakeVault({ "aws.profile": "default" }), serviceId),
        ).toBe(true);
      });
      test(`${serviceId} is configured via access key + secret + region`, async () => {
        expect(
          await isConnectorConfigured(
            fakeVault({
              "aws.access_key_id": "AKIA",
              "aws.secret_access_key": "s",
              "aws.default_region": "us-east-1",
            }),
            serviceId,
          ),
        ).toBe(true);
      });
    }
  });

  test("azure_billing is configured only with the whole Azure service principal", async () => {
    expect(await isConnectorConfigured(fakeVault({}), "azure_billing")).toBe(false);
    expect(
      await isConnectorConfigured(
        fakeVault({ "azure.tenant_id": "t", "azure.client_id": "c" }),
        "azure_billing",
      ),
    ).toBe(false);
    expect(
      await isConnectorConfigured(
        fakeVault({ "azure.tenant_id": "t", "azure.client_id": "c", "azure.client_secret": "s" }),
        "azure_billing",
      ),
    ).toBe(true);
  });

  test("fail-closed: a throwing vault rejects rather than treating the service as configured", async () => {
    await expect(isConnectorConfigured(throwingVault(), "github_actions")).rejects.toThrow();
    await expect(isConnectorConfigured(throwingVault(), "bigquery")).rejects.toThrow();
    await expect(isConnectorConfigured(throwingVault(), "athena")).rejects.toThrow();
    await expect(isConnectorConfigured(throwingVault(), "gmail")).rejects.toThrow();
    await expect(isConnectorConfigured(throwingVault(), "onedrive")).rejects.toThrow();
    // The pre-existing manifest path is fail-closed too.
    await expect(isConnectorConfigured(throwingVault(), "github")).rejects.toThrow();
  });

  // --- Pinning test: no OTHER empty-manifest syncable is left ungated ------------------------
  //
  // Every `CONNECTOR_VAULT_SECRET_KEYS` entry with an EMPTY key list has no manifest-derived
  // signal of its own — before Fix 1, `isConnectorConfigured` fell through to "no signal, no
  // gate" (`true`) for every one of them. This test enumerates that exact set against an EMPTY
  // vault and asserts NONE of them still resolve to `true` — i.e. the derived-check map above
  // covers every empty-manifest service that exists today. A future connector added with an
  // empty manifest key list and no `DERIVED_CONFIGURED_CHECKS` entry fails THIS test (falls
  // through to `true` against an empty vault) rather than silently resuming the fabricated-row
  // bleed this whole fix closes.
  test("no empty-manifest syncable still bypasses the configured-check", async () => {
    const emptyManifestServiceIds = Object.entries(CONNECTOR_VAULT_SECRET_KEYS)
      .filter(([, keys]) => keys.length === 0)
      .map(([serviceId]) => serviceId);

    // Sanity: exactly the services Fix 1 closes (github_billing since Phase 7 slice 5, gitlab_billing since slice 8, bitbucket_billing since slice 9, jenkins_billing since slice 10, aws_billing since slice 11a, gcp_billing since slice 13, bigquery_jobs since Phase 8 S4a, snowflake_usage since S4b) — if this drifts, the manifest
    // changed and this test's premise needs re-checking, not silent adaptation.
    expect(emptyManifestServiceIds.sort()).toEqual(
      [
        "google_drive",
        "gmail",
        "google_photos",
        "google_meet",
        "google_calendar",
        "onedrive",
        "outlook",
        "github_actions",
        "github_billing",
        "supply_chain",
        "gitlab_billing",
        "bitbucket_billing",
        "jenkins_billing",
        "aws_billing",
        "aws_access",
        "okta_access",
        "azure_billing",
        "gcp_billing",
        "bigquery_jobs",
        "snowflake_usage",
        "databricks_usage",
        "bigquery",
        "athena",
        "cloudwatch",
        "sagemaker",
        "cloud_logging",
        "vertex_ai",
      ].sort(),
    );

    const emptyVault = fakeVault({});
    const stillBypassing: string[] = [];
    for (const serviceId of emptyManifestServiceIds) {
      if (await isConnectorConfigured(emptyVault, serviceId)) {
        stillBypassing.push(serviceId);
      }
    }
    expect(stillBypassing).toEqual([]);
  });
});

// A warehouse/BI connector pinned to `[connectors.<id>] credential = "team"` syncs through the I19
// team gate on the team entry's keys (`teamvault.<entry>.<key>`), never the bare `<id>.*` keys. Judged
// on the bare keys alone, a team-credentialed Snowflake read as unconfigured: its run reached the
// warehouse with no `sync.run` egress row and a `not_configured` flag, and a scheduler that skips
// unconfigured runs would never sync it at all.
describe("isConnectorConfigured — a team-pinned warehouse connector", () => {
  const teamPin = (entry?: string) => (serviceId: string) =>
    serviceId === "snowflake"
      ? { credential: "team" as const, ...(entry === undefined ? {} : { teamEntry: entry }) }
      : { credential: "personal" as const };

  test("is configured when its pinned team entry holds one of its keys", async () => {
    const vault = fakeVault({ [teamVaultKey("acme", "snowflake.account")]: "acct" });
    expect(await isConnectorConfigured(vault, "snowflake", undefined, teamPin("acme"))).toBe(true);
  });

  test("is NOT configured when the pinned team entry is empty or missing", async () => {
    // A key under ANOTHER entry, and the bare personal key, do not count for a team pin.
    const vault = fakeVault({
      [teamVaultKey("other", "snowflake.account")]: "acct",
      "snowflake.account": "personal-acct",
    });
    expect(await isConnectorConfigured(vault, "snowflake", undefined, teamPin("acme"))).toBe(false);
  });

  test("is NOT configured when the team pin names no entry", async () => {
    const vault = fakeVault({ [teamVaultKey("acme", "snowflake.account")]: "acct" });
    expect(await isConnectorConfigured(vault, "snowflake", undefined, teamPin())).toBe(false);
  });

  test("an invalid entry name is not configured, and does not throw", async () => {
    const vault = fakeVault({ "teamvault.Bad.Entry.snowflake.account": "acct" });
    expect(await isConnectorConfigured(vault, "snowflake", undefined, teamPin("Bad.Entry"))).toBe(
      false,
    );
  });

  // argocd/flux/mlflow accept `credential = "team"` for their WRITES only: their sync reads the
  // personal keys (`ctx.getSecret`), so a team pin must not change how their sync is judged.
  describe("a team pin on a connector whose SYNC reads personal keys (argocd)", () => {
    const argocdTeamPin = (serviceId: string) =>
      serviceId === "argocd"
        ? { credential: "team" as const, teamEntry: "acme" }
        : { credential: "personal" as const };

    test("personal keys set and an empty team entry: configured", async () => {
      const vault = fakeVault({ "argocd.url": "https://argo.example.com", "argocd.token": "t" });
      expect(await isConnectorConfigured(vault, "argocd", undefined, argocdTeamPin)).toBe(true);
    });

    test("only the team entry populated: NOT configured", async () => {
      const vault = fakeVault({
        [teamVaultKey("acme", "argocd.url")]: "https://argo.example.com",
        [teamVaultKey("acme", "argocd.token")]: "t",
      });
      expect(await isConnectorConfigured(vault, "argocd", undefined, argocdTeamPin)).toBe(false);
    });
  });

  test("a blank team-entry key is treated as absent", async () => {
    const vault = fakeVault({ [teamVaultKey("acme", "snowflake.account")]: "  " });
    expect(await isConnectorConfigured(vault, "snowflake", undefined, teamPin("acme"))).toBe(false);
  });

  test("a personal warehouse keeps the manifest-key check", async () => {
    const personal = () => ({ credential: "personal" as const });
    expect(
      await isConnectorConfigured(
        // An account plus its MCP token (since Phase 8 S4b the account alone is not enough).
        fakeVault({ "snowflake.account": "acct", "snowflake.oauth_token": "t" }),
        "snowflake",
        undefined,
        personal,
      ),
    ).toBe(true);
    expect(
      await isConnectorConfigured(
        fakeVault({ [teamVaultKey("acme", "snowflake.account")]: "acct" }),
        "snowflake",
        undefined,
        personal,
      ),
    ).toBe(false);
  });
});

describe("vantage is configured by its token alone", () => {
  // Without the OPTIONAL_SECRET_KEYS entry a lone `vantage.group_by` would make the connector
  // "configured": the scheduler would append a `sync` egress row per run for a sync that makes no
  // request (the documented I29 bound on isConnectorConfigured).
  test("a lone group_by, cost report or workspace token is NOT configured", async () => {
    for (const key of [
      "vantage.group_by",
      "vantage.cost_report_token",
      "vantage.workspace_token",
    ]) {
      expect(await isConnectorConfigured(fakeVault({ [key]: "x" }), "vantage")).toBe(false);
    }
  });

  test("the api token configures it", async () => {
    expect(await isConnectorConfigured(fakeVault({ "vantage.api_token": "t" }), "vantage")).toBe(
      true,
    );
  });
});

describe("isConnectorConfigured: jenkins_billing", () => {
  test("needs the Jenkins base URL, user and token, all non-blank", async () => {
    const all = {
      "jenkins.base_url": "https://ci.test",
      "jenkins.username": "u",
      "jenkins.api_token": "t",
    };
    expect(await isConnectorConfigured(fakeVault(all), "jenkins_billing")).toBe(true);
    expect(
      await isConnectorConfigured(
        fakeVault({ ...all, "jenkins.api_token": " " }),
        "jenkins_billing",
      ),
    ).toBe(false);
    expect(await isConnectorConfigured(fakeVault({}), "jenkins_billing")).toBe(false);
  });
});
