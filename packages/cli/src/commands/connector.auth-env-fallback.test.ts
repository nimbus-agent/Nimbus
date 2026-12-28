import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import os from "node:os";
import path from "node:path";
import { clearFixture, FAKE_SOCKET_PATH, setFixture } from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import {
  AUTH_ENV_KEYS,
  runConnector,
  setupConnectorTests,
} from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector auth pagerduty — the From e-mail its writes need (C1)", () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    out.reset();
    savedEnv = { ...process.env };
    for (const k of AUTH_ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    clearFixture();
  });

  async function sentParams(args: string[]): Promise<Record<string, unknown>> {
    const mock = createMockIpcClient([{ ok: true, serviceId: "pagerduty", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "pagerduty", ...args]);
    return (mock.calls[0]?.params ?? {}) as Record<string, unknown>;
  }

  it("--username is sent as fromEmail, beside the token", async () => {
    const params = await sentParams(["--token", "k", "--username", "oncall@example.com"]);
    expect(params["fromEmail"]).toBe("oncall@example.com");
    expect(params["personalAccessToken"]).toBe("k");
  });

  it("falls back to NIMBUS_PAGERDUTY_FROM_EMAIL and never to the generic PAGERDUTY_FROM_EMAIL", async () => {
    process.env["PAGERDUTY_FROM_EMAIL"] = "generic@example.com";
    expect(Object.hasOwn(await sentParams(["--token", "k"]), "fromEmail")).toBe(false);
    process.env["NIMBUS_PAGERDUTY_FROM_EMAIL"] = "first@example.com";
    expect((await sentParams(["--token", "k"]))["fromEmail"]).toBe("first@example.com");
  });

  it("without an e-mail the token is still sent and no fromEmail key is", async () => {
    const params = await sentParams(["--token", "k"]);
    expect(params["personalAccessToken"]).toBe("k");
    expect(Object.hasOwn(params, "fromEmail")).toBe(false);
  });

  it("`nimbus connector help` names the e-mail and says why", async () => {
    await runConnector(["help"]);
    expect(out.stdout).toContain("--username");
    expect(out.stdout).toContain("NIMBUS_PAGERDUTY_FROM_EMAIL");
    expect(out.stdout).not.toContain("/ PAGERDUTY_FROM_EMAIL");
    expect(out.stdout).toContain("pagerduty.from_email");
  });
});

describe("runConnector auth jira — the cloud id the Operations alert tools need (C3)", () => {
  const CLOUD_ID = "0a1b2c3d-4e5f-6789-abcd-ef0123456789";
  const JIRA_FLAGS = [
    "--username",
    "me@example.com",
    "--token",
    "k",
    "--api-base",
    "https://acme.atlassian.net",
  ];
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    out.reset();
    savedEnv = { ...process.env };
    for (const k of AUTH_ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    clearFixture();
  });

  async function sentParams(args: string[]): Promise<Record<string, unknown>> {
    const mock = createMockIpcClient([{ ok: true, serviceId: "jira", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "jira", ...args]);
    return (mock.calls[0]?.params ?? {}) as Record<string, unknown>;
  }

  it("--cloud-id reaches connector.auth as cloudId, trimmed", async () => {
    const params = await sentParams([...JIRA_FLAGS, "--cloud-id", `  ${CLOUD_ID} `]);
    expect(params["cloudId"]).toBe(CLOUD_ID);
    expect(params["atlassianEmail"]).toBe("me@example.com");
  });

  it("falls back to NIMBUS_JIRA_CLOUD_ID; the flag wins over it", async () => {
    process.env["NIMBUS_JIRA_CLOUD_ID"] = CLOUD_ID;
    expect((await sentParams(JIRA_FLAGS))["cloudId"]).toBe(CLOUD_ID);
    const other = "ffffffff-4e5f-6789-abcd-ef0123456789";
    expect((await sentParams([...JIRA_FLAGS, "--cloud-id", other]))["cloudId"]).toBe(other);
  });

  it("without one no cloudId key is sent", async () => {
    expect(Object.hasOwn(await sentParams(JIRA_FLAGS), "cloudId")).toBe(false);
  });

  it("a malformed value is refused client-side with the gateway's message, before any request", async () => {
    for (const bad of ["nope", `${CLOUD_ID}/`, "../x"]) {
      const mock = createMockIpcClient([{ ok: true, serviceId: "jira", scopesGranted: [] }]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await expect(
        runConnector(["auth", "jira", ...JIRA_FLAGS, "--cloud-id", bad]),
        bad,
      ).rejects.toThrow("jira cloudId must be an Atlassian cloud id (a UUID)");
      expect(mock.calls, bad).toEqual([]);
    }
    process.env["NIMBUS_JIRA_CLOUD_ID"] = "bad";
    await expect(runConnector(["auth", "jira", ...JIRA_FLAGS])).rejects.toThrow(
      "jira cloudId must be an Atlassian cloud id (a UUID)",
    );
  });

  it("`nimbus connector help` lists the flag, the env, the vault key and the bounds", async () => {
    await runConnector(["help"]);
    expect(out.stdout).toContain("--cloud-id");
    expect(out.stdout).toContain("NIMBUS_JIRA_CLOUD_ID");
    expect(out.stdout).toContain("jira.cloud_id");
    expect(out.stdout).toContain("_edge/tenant_info");
    expect(out.stdout).toContain("Data Center");
    expect(out.stdout).toContain("connector remove jira");
  });
});

describe("runConnector auth — env-fallback success + secondary error branches", () => {
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    out.reset();
    savedEnv = { ...process.env };
    for (const k of AUTH_ENV_KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    clearFixture();
  });

  function fixtureOk(serviceId: string): ReturnType<typeof createMockIpcClient> {
    const mock = createMockIpcClient([{ ok: true, serviceId, scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    return mock;
  }

  it("aws profile-only path (no key pair) succeeds", async () => {
    fixtureOk("aws");
    await runConnector(["auth", "aws", "--aws-profile", "myprofile"]);
    expect(out.stdout).toContain("Stored: aws (not verified)");
  });

  it("aws profile-only path forwards a supplied --aws-region", async () => {
    const mock = fixtureOk("aws");
    await runConnector(["auth", "aws", "--aws-profile", "myprofile", "--aws-region", "eu-west-1"]);
    expect(out.stdout).toContain("Stored: aws (not verified)");
    expect(mock.calls[0]).toEqual({
      method: "connector.auth",
      params: { service: "aws", awsProfile: "myprofile", awsDefaultRegion: "eu-west-1" },
    });
  });

  it("aws key pair without region OR profile throws the region/profile error", async () => {
    await expect(
      runConnector(["auth", "aws", "--aws-access-key", "AKIA", "--aws-secret-key", "sk"]),
    ).rejects.toThrow(/AWS key pair requires --aws-region/);
  });

  it("aws key pair with profile (no region) assigns the profile", async () => {
    fixtureOk("aws");
    await runConnector([
      "auth",
      "aws",
      "--aws-access-key",
      "AKIA",
      "--aws-secret-key",
      "sk",
      "--aws-profile",
      "myprofile",
    ]);
    expect(out.stdout).toContain("Stored: aws (not verified)");
  });

  it("gcp passes through the optional project id", async () => {
    fixtureOk("gcp");
    await runConnector([
      "auth",
      "gcp",
      "--gcp-credentials-json",
      path.join(os.tmpdir(), "gcp.json"),
      "--gcp-project-id",
      "proj-123",
    ]);
    expect(out.stdout).toContain("Stored: gcp (not verified)");
  });

  it("sentry passes through the optional --sentry-url", async () => {
    fixtureOk("sentry");
    await runConnector([
      "auth",
      "sentry",
      "--token",
      "k",
      "--sentry-org",
      "org",
      "--sentry-url",
      "https://sentry.example/",
    ]);
    expect(out.stdout).toContain("Stored: sentry (not verified)");
  });

  it("newrelic passes through the optional account id", async () => {
    fixtureOk("newrelic");
    await runConnector(["auth", "newrelic", "--token", "k", "--newrelic-account-id", "12345"]);
    expect(out.stdout).toContain("Stored: newrelic (not verified)");
  });

  it("datadog passes through the optional --datadog-site", async () => {
    fixtureOk("datadog");
    await runConnector([
      "auth",
      "datadog",
      "--datadog-api-key",
      "a",
      "--datadog-app-key",
      "b",
      "--datadog-site",
      "datadoghq.eu",
    ]);
    expect(out.stdout).toContain("Stored: datadog (not verified)");
  });

  it("github passes --api-base through as apiBaseUrl (a GitHub Enterprise Server), and omits it otherwise", async () => {
    const withBase = fixtureOk("github");
    await runConnector([
      "auth",
      "github",
      "--token",
      "ghp_x",
      "--api-base",
      "https://ghe.example.com/",
    ]);
    expect(withBase.calls[0]).toEqual({
      method: "connector.auth",
      params: {
        service: "github",
        personalAccessToken: "ghp_x",
        apiBaseUrl: "https://ghe.example.com",
      },
    });
    const without = fixtureOk("github");
    await runConnector(["auth", "github", "--token", "ghp_x"]);
    expect(without.calls[0]).toEqual({
      method: "connector.auth",
      params: { service: "github", personalAccessToken: "ghp_x" },
    });
  });

  it("gitlab passes through the optional --api-base", async () => {
    fixtureOk("gitlab");
    await runConnector([
      "auth",
      "gitlab",
      "--token",
      "glpat",
      "--api-base",
      "https://git.example.com/api/v4",
    ]);
    expect(out.stdout).toContain("Stored: gitlab (not verified)");
  });

  it("kubernetes context is set when --context is provided", async () => {
    fixtureOk("kubernetes");
    await runConnector([
      "auth",
      "kubernetes",
      "--kubeconfig",
      path.join(os.tmpdir(), "kube"),
      "--context",
      "staging",
    ]);
    expect(out.stdout).toContain("Stored: kubernetes (not verified)");
  });

  it("bitbucket missing API token throws the API-token error", async () => {
    await expect(runConnector(["auth", "bitbucket", "--username", "u"])).rejects.toThrow(
      /Bitbucket requires an Atlassian API token/,
    );
  });

  it("grafana missing token (base present) throws the token error", async () => {
    await expect(
      runConnector(["auth", "grafana", "--api-base", "https://g.example"]),
    ).rejects.toThrow(/Grafana requires an API token/);
  });

  it("jenkins missing token (user present) throws the token error", async () => {
    await expect(runConnector(["auth", "jenkins", "--username", "u"])).rejects.toThrow(
      /Jenkins requires an API token/,
    );
  });

  it("jenkins missing api-base (user + token present) throws the base error", async () => {
    await expect(
      runConnector(["auth", "jenkins", "--username", "u", "--token", "k"]),
    ).rejects.toThrow(/Jenkins requires --api-base/);
  });

  it("jira missing token (email present) throws the token error", async () => {
    await expect(runConnector(["auth", "jira", "--username", "e@x.com"])).rejects.toThrow(
      /Jira requires an API token/,
    );
  });

  it("jira missing api-base (email + token present) throws the base error", async () => {
    await expect(
      runConnector(["auth", "jira", "--username", "e@x.com", "--token", "k"]),
    ).rejects.toThrow(/Jira requires the site URL/);
  });
});
