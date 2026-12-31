import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  clearFixture,
  FAKE_SOCKET_PATH,
  type RecordedClientConstruction,
  setFixture,
} from "../../test/helpers/cli-mocks.ts";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import {
  AUTH_ENV_KEYS,
  runConnector,
  setupConnectorTests,
} from "./testing/connector.test-helpers.ts";

const { out } = setupConnectorTests();

describe("runConnector auth (help / usage)", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints help pointer when --help is passed with no service", async () => {
    await runConnector(["auth", "--help"]);
    expect(out.stdout.length).toBeGreaterThan(0);
  });

  it("prints PAT-only help when --help is passed with a PAT-only service", async () => {
    await runConnector(["auth", "github", "--help"]);
    expect(out.stdout.length).toBeGreaterThan(0);
  });

  it("throws usage when no service is provided", async () => {
    await expect(runConnector(["auth"])).rejects.toThrow("Usage: nimbus connector auth <service>");
  });
});

type AuthOkRow = { service: string; flags: string[] };
const AUTH_OK_ROWS: AuthOkRow[] = [
  { service: "linear", flags: ["--token", "k"] },
  { service: "github", flags: ["--token", "ghp_x"] },
  { service: "circleci", flags: ["--token", "k"] },
  { service: "pagerduty", flags: ["--token", "k"] },
  { service: "kubernetes", flags: ["--kubeconfig", "/tmp/kube"] },
  {
    service: "aws",
    flags: ["--aws-access-key", "AKIA", "--aws-secret-key", "sk", "--aws-region", "us-east-1"],
  },
  {
    service: "azure",
    flags: ["--azure-tenant-id", "t", "--azure-client-id", "c", "--azure-client-secret", "s"],
  },
  { service: "gcp", flags: ["--gcp-credentials-json", "/tmp/gcp.json"] },
  { service: "iac", flags: ["--enable"] },
  { service: "grafana", flags: ["--api-base", "https://g.example", "--token", "k"] },
  { service: "sentry", flags: ["--token", "k", "--sentry-org", "org"] },
  { service: "newrelic", flags: ["--token", "k"] },
  { service: "datadog", flags: ["--datadog-api-key", "a", "--datadog-app-key", "b"] },
  { service: "gitlab", flags: ["--token", "glpat"] },
  { service: "bitbucket", flags: ["--username", "u", "--token", "app"] },
  { service: "discord", flags: ["--token", "bot", "--enable"] },
  {
    service: "jira",
    flags: ["--username", "e@x.com", "--token", "k", "--api-base", "https://x.atlassian.net"],
  },
  {
    service: "confluence",
    flags: ["--username", "e@x.com", "--token", "k", "--api-base", "https://x.atlassian.net"],
  },
  {
    service: "jenkins",
    flags: ["--username", "u", "--token", "k", "--api-base", "https://ci.example"],
  },
  { service: "backstage", flags: ["--api-base", "https://bs.example", "--token", "k"] },
  { service: "statsig", flags: ["--token", "k"] },
];

type AuthErrRow = { service: string; match: RegExp };
const AUTH_ERR_ROWS: AuthErrRow[] = [
  { service: "linear", match: /Linear requires an API key/ },
  { service: "github", match: /GitHub requires a PAT[\s\S]*nimbus connector detect --source gh/ },
  { service: "circleci", match: /CircleCI requires an API token/ },
  { service: "pagerduty", match: /PagerDuty requires an API token/ },
  { service: "kubernetes", match: /Kubernetes requires --kubeconfig/ },
  { service: "aws", match: /AWS: use --aws-access-key/ },
  { service: "azure", match: /Azure requires tenant id/ },
  { service: "gcp", match: /GCP requires --gcp-credentials-json/ },
  { service: "iac", match: /IaC connector is opt-in/ },
  { service: "grafana", match: /Grafana requires base URL/ },
  { service: "sentry", match: /Sentry requires --token/ },
  { service: "newrelic", match: /New Relic requires --token/ },
  { service: "datadog", match: /Datadog requires --datadog-api-key/ },
  { service: "gitlab", match: /GitLab requires a PAT/ },
  { service: "bitbucket", match: /Bitbucket requires your Atlassian email/ },
  { service: "discord", match: /Discord is off by default/ },
  { service: "jira", match: /Jira requires your Atlassian account email/ },
  { service: "confluence", match: /Confluence requires your Atlassian account email/ },
  { service: "jenkins", match: /Jenkins requires --username/ },
];

describe("runConnector auth — per-applier success", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it.each(AUTH_OK_ROWS)(
    "auth $service succeeds and stores in vault",
    async ({ service, flags }) => {
      const mock = createMockIpcClient([{ ok: true, serviceId: service, scopesGranted: [] }]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await runConnector(["auth", service, ...flags]);
      expect(mock.calls[0]?.method).toBe("connector.auth");
      // The mock response carries no `verified` field, so the CLI falls
      // through to the honest default: stored, not verified.
      expect(out.stdout).toContain(`Stored: ${service} (not verified)`);
      expect(out.stdout).toContain("Credential: stored in the Vault (no OAuth scopes).");
      expect(out.stdout).not.toContain("Scopes:");
    },
  );
});

describe("runConnector auth — connectors the sign-in restarted", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  async function signIn(restarted: string[] | undefined): Promise<string> {
    const reply = { ok: true, serviceId: "linear", scopesGranted: [], restarted };
    const mock = createMockIpcClient([reply]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "linear", "--token", "k"]);
    return out.stdout.toString();
  }

  it("names the services that sync now", async () => {
    expect(await signIn(["gmail", "google_drive"])).toContain("Syncing again: gmail, google_drive");
  });

  it.each([[undefined], [[]]])("says nothing when none were restarted (%p)", async (restarted) => {
    expect(await signIn(restarted)).not.toContain("Syncing again");
  });

  it("passes on what the new credential cannot do", async () => {
    const reply = { ok: true, serviceId: "azure_devops", scopesGranted: [], note: "No code." };
    const mock = createMockIpcClient([reply]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "azure_devops", "--org", "acme", "--token", "t"]);
    expect(out.stdout).toContain("Note: No code.");
  });

  it("names the project the gateway took from a Google key file, and how to choose another", async () => {
    const reply = { ok: true, serviceId: "gcp", scopesGranted: [], keyFileProject: "acme-prod" };
    const mock = createMockIpcClient([reply, { ...reply, keyFileProject: undefined }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "gcp", "--gcp-credentials-json", "/tmp/gcp.json"]);
    expect(out.stdout).toContain("Project: acme-prod (the key file names it)");
    expect(out.stdout).toContain("--gcp-project-id");

    out.reset();
    await runConnector(["auth", "gcp", "--gcp-credentials-json", "/tmp/gcp.json"]);
    expect(out.stdout).not.toContain("Project:");
  });
});

describe("runConnector auth — per-applier primary error (env cleared)", () => {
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

  it.each(AUTH_ERR_ROWS)(
    "auth $service throws before IPC when required input is missing",
    async ({ service, match }) => {
      await expect(runConnector(["auth", service])).rejects.toThrow(match);
    },
  );
});

describe("runConnector auth — help + flag edges", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("auth --help with no service prints the pointer", async () => {
    await runConnector(["auth", "--help"]);
    expect(out.stdout.length).toBeGreaterThan(0);
  });

  it.each([["google_drive"], ["onedrive"], ["slack"], ["notion"]])(
    "auth %s --help prints OAuth setup help",
    async (service) => {
      await runConnector(["auth", service, "--help"]);
      expect(out.stdout.length).toBeGreaterThan(0);
    },
  );

  it("auth with no service argument throws usage", async () => {
    await expect(runConnector(["auth"])).rejects.toThrow(/Usage: nimbus connector auth/);
  });

  it("rejects an invalid --port", async () => {
    await expect(runConnector(["auth", "github", "--port", "abc", "--token", "k"])).rejects.toThrow(
      /Invalid --port/,
    );
  });

  it("passes --port + --scopes through to the auth params", async () => {
    const mock = createMockIpcClient([{ ok: true, serviceId: "github", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "github", "--token", "k", "--port", "9000", "--scopes", "a,b"]);
    const params = mock.calls[0]?.params as Record<string, unknown>;
    expect(params["port"]).toBe(9000);
    expect(params["scopes"]).toEqual(["a", "b"]);
  });

  it("covers the env-fallback path (firstEnvTrimmed) for github", async () => {
    const savedEnv = { ...process.env };
    for (const k of AUTH_ENV_KEYS) delete process.env[k];
    process.env["NIMBUS_GITHUB_PAT"] = "ghp_from_env";
    try {
      const mock = createMockIpcClient([{ ok: true, serviceId: "github", scopesGranted: [] }]);
      setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
      await runConnector(["auth", "github"]);
      expect(out.stdout).toContain("Stored: github (not verified)");
    } finally {
      for (const k of Object.keys(process.env)) delete process.env[k];
      Object.assign(process.env, savedEnv);
    }
  });
});

describe("runConnector auth — verified reporting", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints Verified only when the provider confirmed the credential", async () => {
    const mock = createMockIpcClient([
      { ok: true, serviceId: "github", scopesGranted: [], verified: "verified" },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "github", "--token", "x"]);
    expect(mock.calls[0]?.method).toBe("connector.auth");
    expect(out.stdout).toContain("Verified: github");
    expect(out.stdout).not.toContain("Signed in");
  });

  it("says plainly when the credential was stored but not verified", async () => {
    const mock = createMockIpcClient([
      { ok: true, serviceId: "github", scopesGranted: [], verified: "unverified" },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "github", "--token", "x"]);
    expect(out.stdout).toContain("Stored: github");
    expect(out.stdout).toContain("NOT verified");
    expect(out.stdout).not.toContain("Signed in");
  });

  it("an unprobed connector never claims verification", async () => {
    const mock = createMockIpcClient([
      {
        ok: true,
        serviceId: "datadog",
        scopesGranted: [],
        verified: null,
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "datadog", "--datadog-api-key", "a", "--datadog-app-key", "b"]);
    expect(out.stdout).toContain("Stored: datadog (not verified)");
    expect(out.stdout).not.toContain("Verified:");
    expect(out.stdout).not.toContain("Signed in");
  });
});

describe("runConnector auth — the scopes the reply names", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("prints the granted scopes line for an OAuth service id", async () => {
    // A completed PKCE exchange IS provider confirmation, so the real gateway
    // handler now reports `verified: "verified"` for every OAuth connector.
    const mock = createMockIpcClient([
      {
        ok: true,
        serviceId: "google_drive",
        scopesGranted: ["drive.readonly", "profile"],
        verified: "verified",
      },
    ]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "google_drive"]);
    expect(out.stdout).toContain("Verified: google_drive");
    expect(out.stdout).toContain("Scopes: drive.readonly, profile");
    expect(out.stdout).not.toContain("no OAuth scopes");
  });

  it("prints what a GitHub token may do, which GitHub says when the token is checked", async () => {
    const reply = { ok: true, serviceId: "github", scopesGranted: ["repo", "read:org"] };
    const mock = createMockIpcClient([{ ...reply, verified: "verified" }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "github", "--token", "ghp_x"]);
    expect(out.stdout).toContain("Scopes: repo, read:org");
    expect(out.stdout).not.toContain("no OAuth scopes");
  });

  it("says what a monday.com token may do, for which there are no scopes", async () => {
    const mock = createMockIpcClient([{ ok: true, serviceId: "monday", scopesGranted: [] }]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "monday", "--token", "k"]);
    expect(out.stdout).toContain("A personal token can do everything its user can.");
  });

  it("prints no empty list for an OAuth service without scopes", async () => {
    const reply = { ok: true, serviceId: "notion", scopesGranted: [], verified: "verified" };
    const mock = createMockIpcClient([reply]);
    setFixture({ gatewayState: { socketPath: FAKE_SOCKET_PATH }, ipcClient: mock.client });
    await runConnector(["auth", "notion"]);
    expect(out.stdout).toContain("Credential: stored in the Vault (no OAuth scopes).");
    expect(out.stdout).not.toContain("Scopes:");
  });
});

describe("runConnector auth — per-service help branches", () => {
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it.each([["gmail"], ["google_meet"], ["google_calendar"], ["outlook"], ["teams"]])(
    "auth %s --help prints provider-specific OAuth help",
    async (service) => {
      await runConnector(["auth", service, "--help"]);
      expect(out.stdout.length).toBeGreaterThan(0);
    },
  );

  it("normalizes hyphenated service names in --help (google-drive)", async () => {
    await runConnector(["auth", "google-drive", "--help"]);
    expect(out.stdout.length).toBeGreaterThan(0);
  });
});

describe("connector auth waits for a human, not for an RPC (F17)", () => {
  // Every sibling describe in this file clears the fixture; these two did not, and the LAST
  // fixture set in the file leaked into whatever ran next in the combined `bun test
  // packages/cli/src` run — `negation-examples.test.ts` got this describe's "OAuth client id is
  // not configured" thrower instead of a real gateway lookup. It only reproduced on the
  // macOS/Windows cross-platform legs, which run that scope; the Ubuntu leg runs `packages/cli`
  // and ordered the files differently.
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  /**
   * `nimbus connector auth onedrive` reported `IPC request timed out after 30000ms` while the
   * browser was still on Microsoft's sign-in page. Every other IPC call is a local request that
   * returns in milliseconds; `connector.auth` is the one whose duration is bounded by a person
   * locating a window, signing in, passing MFA and reading a consent screen.
   *
   * Worse than a slow command: the GATEWAY owns the PKCE callback server and finishes the flow
   * after the client gives up, so a sign-in completed past the timeout still stores a credential
   * while the user has been told it failed. The CLI's report and the vault's state disagree, with
   * no way to tell which happened — which is exactly the confusion F11 was buried under.
   */
  it("uses the interactive budget, not the 30s default", async () => {
    const constructions: RecordedClientConstruction[] = [];
    const ipc = createMockIpcClient([{ ok: true, serviceId: "onedrive", scopesGranted: [] }]);
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: { call: ipc.client.call, connect: () => {}, disconnect: () => {} },
      clientConstructions: constructions,
      clackAnswer: true,
    });

    await runConnector(["auth", "onedrive"]);

    expect(constructions).toHaveLength(1);
    expect(constructions[0]?.opts?.requestTimeoutMs).toBe(INTERACTIVE_RPC_TIMEOUT_MS);
  });
});

describe("a timed-out auth does not claim nothing happened (F17)", () => {
  // Clears the fixture for the same reason as the describe above.
  beforeEach(() => {
    out.reset();
  });
  afterEach(() => {
    clearFixture();
  });

  it("names the two commands that settle whether a credential was stored", async () => {
    // The transport says only "IPC request timed out", which reads as "nothing happened" — the
    // one reading that is not safe here, since the gateway keeps the PKCE flow running after the
    // client gives up.
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: () => {},
        disconnect: () => {},
        call: async (): Promise<never> => {
          throw new Error("IPC request timed out after 3600000ms: connector.auth");
        },
      },
      clackAnswer: true,
    });

    await expect(runConnector(["auth", "onedrive"])).rejects.toThrow("may still have completed");
  });

  it("does not add the guidance to an unrelated failure", async () => {
    // A wrong client id is not a timeout, and telling the user to go check the vault for a
    // credential that was never issued would send them looking for something that is not there.
    setFixture({
      gatewayState: { socketPath: FAKE_SOCKET_PATH },
      ipcClient: {
        connect: () => {},
        disconnect: () => {},
        call: async (): Promise<never> => {
          throw new Error("OAuth client id is not configured");
        },
      },
      clackAnswer: true,
    });

    await expect(runConnector(["auth", "onedrive"])).rejects.toThrow(
      "OAuth client id is not configured",
    );
    await expect(runConnector(["auth", "onedrive"])).rejects.not.toThrow(
      "may still have completed",
    );
  });
});
