import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { perServiceOAuthVaultKey } from "../connector-vault.ts";
import { LAZY_MESH } from "./keys.ts";
import { SERVICE_CREDENTIAL_SERVICES } from "./service-credential.ts";
import {
  ARGO,
  driveOnly,
  EXPIRED_OAUTH,
  GOOGLE_TOOLS,
  SCHEMA,
  setupMeshFirstPartyListingTests,
} from "./testing/mesh-first-party-listing.test-helpers.ts";

const { build } = setupMeshFirstPartyListingTests();

function failOnFetch(): { calls: () => number } {
  let n = 0;
  globalThis.fetch = (() => {
    n += 1;
    throw new Error("the credential check must never reach the network");
  }) as unknown as typeof fetch;
  return { calls: () => n };
}

describe("listFirstPartyServerTools: wave-2 services on their own slots", () => {
  test("google_drive configured with its bundle running, gmail unconfigured: gmail is undefined and -1", async () => {
    const fetches = failOnFetch();
    const { m, calls } = await build({
      secrets: driveOnly(),
      slots: { [LAZY_MESH.googleBundle]: GOOGLE_TOOLS },
    });
    const drive = await m.listFirstPartyServerTools("google_drive");
    expect(Object.keys(drive ?? {})).toEqual(["google_drive_gdrive_file_create"]);
    expect(m.toolsGenerationFor("google_drive")).toBeGreaterThanOrEqual(0);
    // The bundle is up and lists gmail's tools, but gmail's OWN credential is absent.
    expect(await m.listFirstPartyServerTools("gmail")).toBeUndefined();
    expect(m.toolsGenerationFor("gmail")).toBe(-1);
    expect(calls).toEqual(["ensureGoogleDriveRunning"]);
    // The credential check read stored keys only: no token refresh, no network.
    expect(fetches.calls()).toBe(0);
  });

  test("a configured service whose server is absent from its running slot is undefined, not {}", async () => {
    const gmailKey = perServiceOAuthVaultKey("gmail") ?? "";
    const { m } = await build({
      secrets: { [gmailKey]: EXPIRED_OAUTH },
      // The bundle came up without gmail (its token could not be refreshed at spawn).
      slots: { [LAZY_MESH.googleBundle]: { google_drive_gdrive_file_create: {} } },
    });
    expect(await m.listFirstPartyServerTools("gmail")).toBeUndefined();
    expect(m.toolsGenerationFor("gmail")).toBe(-1);
  });

  test("each service ensures only its own slot and lists only its own server's keys", async () => {
    const { m, calls } = await build({
      secrets: {
        "github.pat": "p",
        "jira.api_token": "t",
        "jira.email": "e",
        "jira.base_url": "u",
      },
      slots: {
        [LAZY_MESH.github]: {
          github_github_issue_create: { inputSchema: SCHEMA },
          github_actions_gha_run_trigger: { inputSchema: SCHEMA },
        },
        [LAZY_MESH.jira]: { jira_jira_issue_create: { inputSchema: SCHEMA } },
      },
    });
    expect(Object.keys((await m.listFirstPartyServerTools("github")) ?? {})).toEqual([
      "github_github_issue_create",
    ]);
    expect(Object.keys((await m.listFirstPartyServerTools("jira")) ?? {})).toEqual([
      "jira_jira_issue_create",
    ]);
    expect(calls).toEqual(["ensureGithubRunning", "ensureJiraRunning"]);
  });

  test("a partial multi-key credential (jira without base_url) is unconfigured", async () => {
    const { m, ensures } = await build({
      secrets: { "jira.api_token": "t", "jira.email": "e" },
      slots: { [LAZY_MESH.jira]: { jira_jira_issue_create: {} } },
    });
    expect(await m.listFirstPartyServerTools("jira")).toBeUndefined();
    expect(ensures()).toBe(0);
  });

  test("onedrive ensures ONLY the Microsoft bundle slot and lists only its own server's keys (C1)", async () => {
    const { m, calls } = await build({
      secrets: { "microsoft.oauth": EXPIRED_OAUTH },
      slots: {
        [LAZY_MESH.microsoftBundle]: {
          onedrive_onedrive_item_move: { inputSchema: SCHEMA },
          outlook_outlook_draft_create: { inputSchema: SCHEMA },
        },
      },
    });
    expect(m.toolsGenerationFor("onedrive")).toBe(-1);
    expect(Object.keys((await m.listFirstPartyServerTools("onedrive")) ?? {})).toEqual([
      "onedrive_onedrive_item_move",
    ]);
    expect(m.toolsGenerationFor("onedrive")).toBeGreaterThanOrEqual(0);
    expect(calls).toEqual(["ensureMicrosoftBundleRunning"]);
  });

  test("pagerduty ensures ONLY its own slot; -1 until a listing confirmed it (C1)", async () => {
    const { m, calls } = await build({
      secrets: { "pagerduty.api_token": "t", "pagerduty.from_email": "a@b.co" },
      slots: {
        [LAZY_MESH.pagerduty]: { pagerduty_pd_incident_acknowledge: { inputSchema: SCHEMA } },
      },
    });
    expect(m.toolsGenerationFor("pagerduty")).toBe(-1);
    expect(Object.keys((await m.listFirstPartyServerTools("pagerduty")) ?? {})).toEqual([
      "pagerduty_pd_incident_acknowledge",
    ]);
    expect(m.toolsGenerationFor("pagerduty")).toBe(0);
    expect(calls).toEqual(["ensurePagerdutyRunning"]);
  });

  test("an unconfigured onedrive or pagerduty (token without from_email) never reaches any ensure*", async () => {
    const { m, ensures } = await build({
      secrets: { "pagerduty.api_token": "t" },
      slots: {
        [LAZY_MESH.microsoftBundle]: { onedrive_onedrive_item_move: {} },
        [LAZY_MESH.pagerduty]: { pagerduty_pd_incident_acknowledge: {} },
      },
    });
    for (const s of ["onedrive", "pagerduty"]) {
      expect(await m.listFirstPartyServerTools(s), s).toBeUndefined();
      expect(m.toolsGenerationFor(s), s).toBe(-1);
    }
    expect(ensures()).toBe(0);
  });

  // D1: the seven services the API-backed Wave 4 rows need. Each: its own slot, its own ensure,
  // its own tool keys, a generation only after a confirming listing, and -1 when unconfigured.
  const D1_SERVICES: ReadonlyArray<{
    service: string;
    secrets: Record<string, string>;
    slot: string;
    ensure: string;
    tool: string;
  }> = [
    {
      service: "bitbucket",
      secrets: { "bitbucket.username": "u", "bitbucket.app_password": "p" },
      slot: LAZY_MESH.bitbucket,
      ensure: "ensureBitbucketRunning",
      tool: "bitbucket_bitbucket_pr_merge",
    },
    {
      service: "jenkins",
      secrets: {
        "jenkins.base_url": "https://ci.example.com",
        "jenkins.username": "u",
        "jenkins.api_token": "t",
      },
      slot: LAZY_MESH.jenkins,
      ensure: "ensureJenkinsRunning",
      tool: "jenkins_jenkins_build_trigger",
    },
    {
      service: "circleci",
      secrets: { "circleci.api_token": "t" },
      slot: LAZY_MESH.circleci,
      ensure: "ensureCircleciRunning",
      tool: "circleci_circleci_job_cancel",
    },
    {
      service: "github_actions",
      secrets: { "github.pat": "p" },
      slot: LAZY_MESH.github,
      ensure: "ensureGithubRunning",
      tool: "github_actions_gha_run_trigger",
    },
    {
      service: "aws",
      secrets: {
        "aws.access_key_id": "AKIA0001",
        "aws.secret_access_key": "SK0001",
        "aws.default_region": "us-east-1",
      },
      slot: LAZY_MESH.aws,
      ensure: "ensureAwsRunning",
      tool: "aws_aws_lambda_invoke",
    },
    {
      service: "azure_devops",
      secrets: {
        "azure_devops.org": "contoso",
        "azure_devops.token": "t",
        "azure_devops.user_id": "1",
      },
      slot: LAZY_MESH.azureDevops,
      ensure: "ensureAzureDevopsRunning",
      tool: "azure_devops_azure_devops_ticket_assign",
    },
    {
      service: "azure",
      secrets: {
        "azure.tenant_id": "t",
        "azure.client_id": "c",
        "azure.client_secret": "s",
      },
      slot: LAZY_MESH.phase3Bundle,
      ensure: "ensurePhase3BundleRunning",
      tool: "azure_azure_app_service_restart",
    },
    {
      service: "gcp",
      secrets: { "gcp.credentials_json_path": "/etc/gcp.json" },
      slot: LAZY_MESH.phase3Bundle,
      ensure: "ensurePhase3BundleRunning",
      tool: "gcp_gcp_cloud_run_deploy",
    },
  ];

  for (const c of D1_SERVICES) {
    test(`${c.service} (D1): configured lists its own keys, ensures exactly its slot, and gets a generation; unconfigured is -1 with no ensure`, async () => {
      const slots = {
        [c.slot]: { [c.tool]: { inputSchema: SCHEMA }, foreign_x_y: { inputSchema: SCHEMA } },
      };
      const on = await build({ secrets: c.secrets, slots });
      expect(on.m.toolsGenerationFor(c.service)).toBe(-1);
      expect(Object.keys((await on.m.listFirstPartyServerTools(c.service)) ?? {})).toEqual([
        c.tool,
      ]);
      expect(on.m.toolsGenerationFor(c.service)).toBeGreaterThanOrEqual(0);
      expect(on.calls).toEqual([c.ensure]);
      await on.m.disconnect();
      const off = await build({ secrets: {}, slots });
      expect(await off.m.listFirstPartyServerTools(c.service)).toBeUndefined();
      expect(off.m.toolsGenerationFor(c.service)).toBe(-1);
      expect(off.ensures()).toBe(0);
    });
  }

  // D3b: the deploy and mobile-release services list through the phase-3 spawner's own check.
  const D3B_SERVICES = [
    {
      service: "vercel",
      secrets: { "vercel.token": "t" },
      tool: "vercel_vercel_deployment_promote",
    },
    {
      service: "netlify",
      secrets: { "netlify.token": "t" },
      tool: "netlify_netlify_build_trigger",
    },
    {
      service: "bitrise",
      secrets: { "bitrise.token": "t" },
      tool: "bitrise_bitrise_build_trigger",
    },
    {
      service: "codemagic",
      secrets: { "codemagic.token": "t" },
      tool: "codemagic_codemagic_build_trigger",
    },
    {
      service: "testflight",
      secrets: {
        "testflight.issuer_id": "i",
        "testflight.key_id": "k",
        "testflight.private_key": "p",
      },
      tool: "testflight_testflight_build_distribute",
    },
    {
      service: "firebase",
      secrets: { "firebase.service_account_json": "{}", "firebase.app_ids": "1:1:android:a" },
      tool: "firebase_firebase_app_distribution_distribute",
    },
  ] as const;
  for (const c of D3B_SERVICES) {
    test(`${c.service} (D3b): configured lists its phase-3 slot and ensures the bundle; unconfigured, or with only a sibling's credential, is -1 with no ensure`, async () => {
      const slots = {
        [LAZY_MESH.phase3Bundle]: {
          [c.tool]: { inputSchema: SCHEMA },
          foreign_x_y: { inputSchema: SCHEMA },
        },
      };
      const on = await build({ secrets: c.secrets, slots });
      expect(Object.keys((await on.m.listFirstPartyServerTools(c.service)) ?? {})).toEqual([
        c.tool,
      ]);
      expect(on.m.toolsGenerationFor(c.service)).toBeGreaterThanOrEqual(0);
      expect(on.calls).toEqual(["ensurePhase3BundleRunning"]);
      await on.m.disconnect();
      // The Vercel token configures Vercel only; an incomplete credential set configures nothing.
      const sibling = await build({ secrets: ARGO, slots });
      expect(await sibling.m.listFirstPartyServerTools(c.service)).toBeUndefined();
      expect(sibling.m.toolsGenerationFor(c.service)).toBe(-1);
      expect(sibling.ensures()).toBe(0);
    });
  }

  test("testflight and firebase need every credential part: one part alone lists nothing", async () => {
    const slots = {
      [LAZY_MESH.phase3Bundle]: {
        testflight_x: { inputSchema: SCHEMA },
        firebase_x: { inputSchema: SCHEMA },
      },
    };
    const t = await build({
      secrets: { "testflight.issuer_id": "i", "testflight.key_id": "k" },
      slots,
    });
    expect(await t.m.listFirstPartyServerTools("testflight")).toBeUndefined();
    await t.m.disconnect();
    const f = await build({ secrets: { "firebase.service_account_json": "{}" }, slots });
    expect(await f.m.listFirstPartyServerTools("firebase")).toBeUndefined();
    expect(f.ensures()).toBe(0);
  });

  test("github_actions is not configured by a GitLab token or a Bitbucket login (its own check, its own slot)", async () => {
    const { m, ensures } = await build({
      secrets: { "gitlab.pat": "p", "bitbucket.username": "u", "bitbucket.app_password": "p" },
      slots: { [LAZY_MESH.github]: { github_actions_gha_run_trigger: { inputSchema: SCHEMA } } },
    });
    expect(await m.listFirstPartyServerTools("github_actions")).toBeUndefined();
    expect(ensures()).toBe(0);
  });

  test("obsidian is configured by its vault paths, never by the Vault", async () => {
    const without = await build({ slots: { [LAZY_MESH.obsidian]: { obsidian_x: {} } } });
    expect(await without.m.listFirstPartyServerTools("obsidian")).toBeUndefined();
    expect(without.ensures()).toBe(0);
    await without.m.disconnect();
    const withPaths = await build({
      obsidianVaultPaths: [join(tmpdir(), "vault")],
      slots: { [LAZY_MESH.obsidian]: { obsidian_obsidian_append_to_daily_note: {} } },
    });
    expect(Object.keys((await withPaths.m.listFirstPartyServerTools("obsidian")) ?? {})).toEqual([
      "obsidian_obsidian_append_to_daily_note",
    ]);
    expect(withPaths.calls).toEqual(["ensureObsidianRunning"]);
  });

  test("a later listing that finds the credential gone takes the generation back to -1", async () => {
    const { m } = await build({
      secrets: { "github.pat": "p" },
      slots: { [LAZY_MESH.github]: { github_github_issue_create: {} } },
    });
    await m.listFirstPartyServerTools("github");
    expect(m.toolsGenerationFor("github")).toBeGreaterThanOrEqual(0);
    await (m as unknown as { vault: { delete(k: string): Promise<void> } }).vault.delete(
      "github.pat",
    );
    expect(await m.listFirstPartyServerTools("github")).toBeUndefined();
    expect(m.toolsGenerationFor("github")).toBe(-1);
  });

  test("every wave-2 service in the listing map has its own credential predicate", () => {
    expect([...SERVICE_CREDENTIAL_SERVICES]).toEqual(
      [
        "apple",
        "athena",
        "aws",
        "azure_devops",
        "bitbucket",
        "cloudwatch",
        "sagemaker",
        "circleci",
        "confluence",
        "discord",
        "github",
        "github_actions",
        "gitlab",
        "gmail",
        "google_calendar",
        "google_drive",
        "jenkins",
        "jira",
        "kubernetes",
        "linear",
        "monday",
        "notion",
        "obsidian",
        "onedrive",
        "outlook",
        "pagerduty",
        "slack",
        "teams",
      ].sort((a, b) => a.localeCompare(b)),
    );
  });
});
