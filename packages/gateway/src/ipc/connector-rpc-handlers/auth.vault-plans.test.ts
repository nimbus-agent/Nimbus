// What each token or secret connector stores, in order: egress row, probe, Vault writes, registration.
import { describe, expect, test } from "bun:test";
import type { ConnectorServiceId } from "../../connectors/connector-catalog.ts";
import { CREDENTIAL_PROBES, type ProbeVerdict } from "../../connectors/credential-probe.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { handleConnectorAuth } from "./auth.ts";
import {
  expectStampedDuring,
  refusal,
  registered,
  setupConnectorAuthTests,
  success,
} from "./testing/auth.test-helpers.ts";

const { recordingCtx } = setupConnectorAuthTests();

/** The cost syncs that use a connector's credential: a sign-in registers them just before the connector. */
const COST_SYNCS: Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>> = {
  gitlab: ["gitlab_billing"],
  bitbucket: ["bitbucket_billing"],
  jenkins: ["jenkins_billing"],
  aws: ["aws_billing"],
  azure: ["azure_billing"],
  gcp: ["gcp_billing", "bigquery_jobs"],
};
const registrations = (id: ConnectorServiceId): string[] =>
  [...(COST_SYNCS[id] ?? []), id].map((service) => registered(service));

/**
 * The shared PAT-handler helpers (`registerAndSucceed`, `writeOrDeleteConnectorSecret`,
 * `tokenOnlyConnectorAuth`), driven through `handleConnectorAuth`. Every Vault op, credential
 * probe, probe-egress append and scheduler registration goes into ONE ordered log, so each
 * assertion pins ORDER and not just the end state: for a probed service the egress row and the
 * probe come before any write (I29), and for every service the registration comes after all writes.
 */
describe("PAT handlers — the exact Vault plan, then the shared registration tail", () => {
  /** Every PAT/secret handler with no credential probe: its request, then its Vault ops in order. */
  const NO_PROBE_PLANS: ReadonlyArray<{
    readonly label: string;
    readonly service: ConnectorServiceId;
    readonly fields: Record<string, unknown>;
    readonly plan: readonly string[];
  }> = [
    {
      label: "linear",
      service: "linear",
      fields: { token: " t " },
      plan: ["write:linear.api_key=t"],
    },
    {
      label: "circleci",
      service: "circleci",
      fields: { personalAccessToken: "t" },
      plan: ["write:circleci.api_token=t"],
    },
    {
      label: "pagerduty",
      service: "pagerduty",
      fields: { token: "t" },
      plan: ["write:pagerduty.api_token=t"],
    },
    {
      label: "discord",
      service: "discord",
      fields: { discordOptIn: true, token: "t" },
      plan: ["write:discord.bot_token=t", "write:discord.enabled=1"],
    },
    {
      label: "aws key pair + region",
      service: "aws",
      fields: { awsAccessKeyId: "AK", awsSecretAccessKey: "SK", awsDefaultRegion: " eu-west-1 " },
      plan: [
        "write:aws.access_key_id=AK",
        "write:aws.secret_access_key=SK",
        "write:aws.default_region=eu-west-1",
        "delete:aws.profile",
      ],
    },
    {
      label: "aws key pair + profile",
      service: "aws",
      fields: { awsAccessKeyId: "AK", awsSecretAccessKey: "SK", awsProfile: " dev " },
      plan: [
        "write:aws.access_key_id=AK",
        "write:aws.secret_access_key=SK",
        "delete:aws.default_region",
        "write:aws.profile=dev",
      ],
    },
    {
      label: "aws profile only",
      service: "aws",
      fields: { awsProfile: "dev" },
      plan: [
        "delete:aws.access_key_id",
        "delete:aws.secret_access_key",
        "delete:aws.default_region",
        "write:aws.profile=dev",
      ],
    },
    {
      label: "aws profile + region",
      service: "aws",
      fields: { awsProfile: "dev", awsDefaultRegion: "eu-west-1" },
      plan: [
        "delete:aws.access_key_id",
        "delete:aws.secret_access_key",
        "write:aws.default_region=eu-west-1",
        "write:aws.profile=dev",
      ],
    },
    {
      label: "azure",
      service: "azure",
      fields: { tenantId: "t", clientId: "c", clientSecret: "s" },
      plan: ["write:azure.tenant_id=t", "write:azure.client_id=c", "write:azure.client_secret=s"],
    },
    {
      label: "gcp gcloud mode",
      service: "gcp",
      fields: { authSource: "gcloud", projectId: "p" },
      plan: [
        "write:gcp.auth_source=gcloud",
        "write:gcp.project_id=p",
        "delete:gcp.credentials_json_path",
      ],
    },
    {
      label: "gcp key mode",
      service: "gcp",
      fields: { credentialsJsonPath: "/sa.json", projectId: " p " },
      plan: [
        "write:gcp.credentials_json_path=/sa.json",
        "delete:gcp.auth_source",
        "write:gcp.project_id=p",
      ],
    },
    { label: "iac", service: "iac", fields: { iacOptIn: true }, plan: ["write:iac.enabled=1"] },
    {
      label: "grafana",
      service: "grafana",
      fields: { apiBaseUrl: "https://g.example/", token: "t" },
      plan: ["write:grafana.url=https://g.example", "write:grafana.api_token=t"],
    },
    {
      label: "sentry",
      service: "sentry",
      fields: { token: "t", orgSlug: "o" },
      plan: ["write:sentry.auth_token=t", "write:sentry.org_slug=o", "delete:sentry.url"],
    },
    {
      label: "sentry + url",
      service: "sentry",
      fields: { token: "t", orgSlug: "o", sentryUrl: " https://s.example// " },
      plan: [
        "write:sentry.auth_token=t",
        "write:sentry.org_slug=o",
        "write:sentry.url=https://s.example",
      ],
    },
    {
      // Keyed on the NORMALIZED value: "/" strips to "" and clears the key (contrast gitlab below).
      label: "sentry + a url that normalizes to empty",
      service: "sentry",
      fields: { token: "t", orgSlug: "o", sentryUrl: "/" },
      plan: ["write:sentry.auth_token=t", "write:sentry.org_slug=o", "delete:sentry.url"],
    },
    {
      label: "newrelic",
      service: "newrelic",
      fields: { token: "t" },
      plan: ["write:newrelic.api_key=t", "delete:newrelic.account_id"],
    },
    {
      label: "newrelic + account",
      service: "newrelic",
      fields: { token: "t", accountId: " 42 " },
      plan: ["write:newrelic.api_key=t", "write:newrelic.account_id=42"],
    },
    {
      label: "newrelic + blank account",
      service: "newrelic",
      fields: { token: "t", accountId: "   " },
      plan: ["write:newrelic.api_key=t", "delete:newrelic.account_id"],
    },
    {
      label: "datadog",
      service: "datadog",
      fields: { apiKey: "a", appKey: "b" },
      plan: ["write:datadog.api_key=a", "write:datadog.app_key=b", "delete:datadog.site"],
    },
    {
      label: "datadog + site",
      service: "datadog",
      fields: { apiKey: "a", appKey: "b", site: " datadoghq.eu " },
      plan: [
        "write:datadog.api_key=a",
        "write:datadog.app_key=b",
        "write:datadog.site=datadoghq.eu",
      ],
    },
    {
      label: "kubernetes",
      service: "kubernetes",
      fields: { kubeconfig: "/k" },
      plan: ["write:kubernetes.kubeconfig=/k", "delete:kubernetes.context"],
    },
    {
      label: "kubernetes + context",
      service: "kubernetes",
      fields: { kubeconfig: "/k", context: " prod " },
      plan: ["write:kubernetes.kubeconfig=/k", "write:kubernetes.context=prod"],
    },
    {
      label: "kubernetes + blank context",
      service: "kubernetes",
      fields: { kubeconfig: "/k", context: "   " },
      plan: ["write:kubernetes.kubeconfig=/k", "delete:kubernetes.context"],
    },
    {
      label: "kubernetes + non-string context",
      service: "kubernetes",
      fields: { kubeconfig: "/k", context: 7 },
      plan: ["write:kubernetes.kubeconfig=/k", "delete:kubernetes.context"],
    },
  ];

  for (const { label, service, fields, plan } of NO_PROBE_PLANS) {
    test(`${label}: no probe, the planned Vault ops, then one registration at the default interval, stamped now`, async () => {
      const seq: string[] = [];
      const stamps: number[] = [];
      const before = Date.now();
      const hit = await handleConnectorAuth(recordingCtx(service, fields, seq, null, stamps));
      const after = Date.now();
      expect(seq).toEqual([...plan, ...registrations(service)]);
      expectStampedDuring(stamps, before, after);
      expect(hit).toEqual(success(service));
    });
  }

  /** The probed handlers that end on the shared tail (github keeps its own two-service tail). */
  const PROBED_PLANS: ReadonlyArray<{
    readonly service: ConnectorServiceId;
    readonly fields: Record<string, unknown>;
    readonly plan: readonly string[];
  }> = [
    {
      service: "gitlab",
      fields: { token: "t" },
      plan: ["write:gitlab.pat=t", "delete:gitlab.api_base"],
    },
    {
      service: "jenkins",
      fields: { apiBaseUrl: "https://ci.example/", username: "u", token: "t" },
      plan: [
        "write:jenkins.base_url=https://ci.example",
        "write:jenkins.username=u",
        "write:jenkins.api_token=t",
      ],
    },
    {
      service: "bitbucket",
      fields: { username: "u", token: "t" },
      plan: ["write:bitbucket.email=u", "write:bitbucket.api_token=t"],
    },
  ];

  const PASSING_VERDICTS: ReadonlyArray<{
    readonly verdict: ProbeVerdict | null;
    readonly verified: "verified" | "unverified" | null;
  }> = [
    // `scopes` on a valid verdict is deliberately non-empty: only github threads the probe's
    // scopes onto `scopesGranted`, so these three must still report `[]`.
    { verdict: { kind: "valid", scopes: ["read"] }, verified: "verified" },
    { verdict: { kind: "unconfirmed" }, verified: "unverified" },
    { verdict: null, verified: null },
  ];

  for (const { service, fields, plan } of PROBED_PLANS) {
    for (const { verdict, verified } of PASSING_VERDICTS) {
      test(`${service}: egress row, probe, the planned writes, then registration (verdict ${verdict?.kind ?? "null"})`, async () => {
        const seq: string[] = [];
        const stamps: number[] = [];
        const before = Date.now();
        const hit = await handleConnectorAuth(recordingCtx(service, fields, seq, verdict, stamps));
        const after = Date.now();
        expect(seq).toEqual([
          `egress:${service}`,
          `probe:${service}`,
          ...plan,
          ...registrations(service),
        ]);
        expectStampedDuring(stamps, before, after);
        expect(hit).toEqual(success(service, verified));
      });
    }

    test(`${service}: a rejected credential stores nothing and registers nothing`, async () => {
      const seq: string[] = [];
      const err = await refusal(
        recordingCtx(service, fields, seq, { kind: "rejected", httpStatus: 401 }),
      );
      expect(err).toBeInstanceOf(ConnectorRpcError);
      expect(err).toMatchObject({
        rpcCode: -32602,
        message: `${service} rejected the credential (HTTP 401). Nothing was stored.`,
      });
      expect(seq).toEqual([`egress:${service}`, `probe:${service}`]);
    });
  }

  test('gitlab keeps its own api_base rule: a supplied base that normalizes to "" is stored, not deleted', async () => {
    // Unlike sentry's url above, gitlab keys the branch on whether a base was SUPPLIED.
    const seq: string[] = [];
    await handleConnectorAuth(recordingCtx("gitlab", { token: "t", apiBaseUrl: "/" }, seq));
    expect(seq).toEqual([
      "egress:gitlab",
      "probe:gitlab",
      "write:gitlab.pat=t",
      "write:gitlab.api_base=",
      ...registrations("gitlab"),
    ]);
  });

  test("every service with a registered credential probe runs it before its first write", async () => {
    // Iterates CREDENTIAL_PROBES itself, not a hand-kept list. `tokenOnlyConnectorAuth` never
    // probes, so a probe registered for one of its services would otherwise be skipped silently
    // and the credential stored unchecked. One request carries every field a probed handler needs.
    const probed = Object.keys(CREDENTIAL_PROBES) as ConnectorServiceId[];
    expect(probed.length).toBeGreaterThan(0);
    const fields = {
      token: "t",
      username: "u",
      apiBaseUrl: "https://x.example",
      atlassianEmail: "e@x.example",
    };
    // Prometheus takes a token or a user name, and refuses a request with both.
    const own: Partial<Record<ConnectorServiceId, Record<string, string>>> = {
      prometheus: { token: "t", apiBaseUrl: "https://x.example" },
    };
    for (const id of probed) {
      const seq: string[] = [];
      await handleConnectorAuth(recordingCtx(id, own[id] ?? fields, seq));
      expect(seq.slice(0, 2)).toEqual([`egress:${id}`, `probe:${id}`]);
      expect(seq.some((op) => op.startsWith("write:"))).toBe(true);
    }
  });
});
