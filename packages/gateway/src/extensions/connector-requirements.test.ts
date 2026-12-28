import { describe, expect, test } from "bun:test";
import { CONNECTOR_VAULT_SECRET_KEYS } from "../connectors/connector-secrets-manifest.ts";
import { patConnectorAuthServiceIds } from "../ipc/connector-rpc-handlers/auth.ts";
import { connectorRequirementStatuses } from "./connector-requirements.ts";
import {
  firstKey,
  OWN_API_KEY,
  one,
  setupConnectorRequirementsTests,
  TABLE,
} from "./testing/connector-requirements.test-helpers.ts";

const scene = setupConnectorRequirementsTests();
const { synced, installOwner, grantOwner } = scene;

describe("connectorRequirementStatuses", () => {
  test("a bundled connector with its key set and a sync is met", async () => {
    await scene.vault.set(firstKey("github"), "ghp_x");
    synced("github");
    expect(
      await connectorRequirementStatuses({ db: scene.db, vault: scene.vault }, one(["github"])),
    ).toEqual([
      {
        connector: "github",
        state: "met",
        owner: { kind: "bundled" },
        fix: [],
        interactive: false,
        requiredBy: ["com.a"],
      },
    ]);
  });

  test("a bundled token connector with no key names connector auth with its --token flag", async () => {
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["github"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual(["nimbus connector auth github --token <token>"]);
    expect(s?.interactive).toBe(false);
  });

  test.each([
    ["jira", "nimbus connector auth jira --username <email> --token <api_token> --api-base <url>"],
    [
      "confluence",
      "nimbus connector auth confluence --username <email> --token <api_token> --api-base <url>",
    ],
    [
      "bitbucket",
      "nimbus connector auth bitbucket --username <atlassian_email> --token <api_token>",
    ],
    ["sentry", "nimbus connector auth sentry --token <token> --sentry-org <slug>"],
    [
      "jenkins",
      "nimbus connector auth jenkins --username <user> --token <api_token> --api-base <url>",
    ],
    ["grafana", "nimbus connector auth grafana --api-base <url> --token <api_token>"],
    ["discord", "nimbus connector auth discord --token <bot_token> --enable"],
    [
      "datadog",
      "nimbus connector auth datadog --datadog-api-key <api_key> --datadog-app-key <app_key>",
    ],
    ["kubernetes", "nimbus connector auth kubernetes --kubeconfig <path>"],
    ["aws", "nimbus connector auth aws --aws-profile <profile>"],
    [
      "azure",
      "nimbus connector auth azure --azure-tenant-id <id> --azure-client-id <id> --azure-client-secret <secret>",
    ],
    ["gcp", "nimbus connector auth gcp --gcp-credentials-json <path>"],
    ["iac", "nimbus connector auth iac --enable"],
  ])("%s's fix names every flag connector auth requires", async (id, command) => {
    const [s] = await connectorRequirementStatuses({ db: scene.db, vault: scene.vault }, one([id]));
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual([command]);
  });

  /**
   * The connectors whose `nimbus connector auth` needs `--token` and nothing else. The source of
   * truth is the CLI, `packages/cli/src/commands/connector/auth-appliers-*.ts` (each `apply*ConnectorAuth`): a
   * connector belongs here only when its CLI auth succeeds with `--token` alone.
   */
  const TOKEN_ONLY_CLI_AUTH = [
    "github",
    "gitlab",
    "linear",
    "monday",
    "circleci",
    "pagerduty",
    "newrelic",
  ];

  test("every connector auth token connector beyond the token-only ones names its own flags", async () => {
    const ids = patConnectorAuthServiceIds();
    expect(ids).toEqual(expect.arrayContaining(TOKEN_ONLY_CLI_AUTH));
    for (const id of ids) {
      const [s] = await connectorRequirementStatuses(
        { db: scene.db, vault: scene.vault },
        one([id]),
      );
      const fallback = `nimbus connector auth ${id} --token <token>`;
      if (id === "snowflake") continue; // its auth is the usage key pair only (connector-requirements-snowflake.test.ts)
      if (TOKEN_ONLY_CLI_AUTH.includes(id)) {
        expect({ id, fix: s?.fix }).toEqual({ id, fix: [fallback] });
      } else {
        expect({ id, fix: s?.fix }).not.toEqual({ id, fix: [fallback] });
        expect(s?.fix[0]?.startsWith(`nimbus connector auth ${id} `)).toBe(true);
      }
    }
  });

  test("an OAuth connector with no key names plain connector auth", async () => {
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["gmail"]),
    );
    expect(s?.fix).toEqual(["nimbus connector auth gmail"]);
    expect(s?.interactive).toBe(true);
  });

  test("a connector that connector auth refuses names one vault set per manifest key", async () => {
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["vercel"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual(CONNECTOR_VAULT_SECRET_KEYS.vercel.map((k) => `nimbus vault set ${k}`));
    expect(s?.fix.length).toBeGreaterThan(0);
    expect(s?.interactive).toBe(false);
  });

  test("configured but never synced is a warning with the sync command", async () => {
    await scene.vault.set(firstKey("github"), "ghp_x");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["github"]),
    );
    expect(s?.state).toBe("configured_never_synced");
    expect(s?.fix).toEqual(["nimbus connector sync github"]);
  });

  test("an id the gateway does not know is unknown, never met", async () => {
    synced("not_a_connector");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["not-a-connector"]),
    );
    expect(s?.connector).toBe("not-a-connector");
    expect(s?.state).toBe("unknown_connector");
    expect(s?.fix).toEqual([]);
  });

  test("hyphenated id resolves and keeps the manifest spelling", async () => {
    const before = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["great-expectations"]),
    );
    expect(before[0]?.connector).toBe("great-expectations");
    expect(before[0]?.state).toBe("not_connected");
    expect(before[0]?.fix).toEqual(
      CONNECTOR_VAULT_SECRET_KEYS.great_expectations.map((k) => `nimbus vault set ${k}`),
    );

    await scene.vault.set(firstKey("great_expectations"), "/results");
    synced("great_expectations");
    const after = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["great-expectations"]),
    );
    expect(after[0]?.connector).toBe("great-expectations");
    expect(after[0]?.state).toBe("met");
  });

  test("a reused credential points at its source service", async () => {
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["github_actions"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.fix).toEqual(["nimbus connector auth github --token <token>"]);
  });

  test("OAuth connectors are interactive, token connectors are not", async () => {
    const out = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["gmail", "github"]),
    );
    expect(out.map((s) => [s.connector, s.interactive])).toEqual([
      ["github", false],
      ["gmail", true],
    ]);
  });

  test("the real table: readwise with its key set but no extension installed is never met", async () => {
    // audit-ignore-next-line D11-vault-key (the legacy readwise key, set as a fixture)
    await scene.vault.set("readwise.token", "set");
    synced("readwise");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["readwise"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(s?.owner).toEqual({ kind: "extension", extensionId: "com.nimbus.readwise" });
    expect(s?.fix).toEqual(["nimbus extension install com.nimbus.readwise"]);
  });

  test("an unbundled id with no continuity entry is unknown_connector", async () => {
    // audit-ignore-next-line D11-vault-key (the legacy readwise key, set as a fixture)
    await scene.vault.set("readwise.token", "set");
    synced("readwise");
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: [] },
      one(["readwise"]),
    );
    expect(s?.state).toBe("unknown_connector");
    expect(s?.fix).toEqual([]);
  });

  test("each of an owner's credentials is read from the Vault once, blank ones included", async () => {
    installOwner();
    grantOwner();
    await scene.vault.set("legacyx.token", "set");
    synced("legacyx");
    const reads: string[] = [];
    const realGet = scene.vault.get.bind(scene.vault);
    scene.vault.get = async (key: string) => {
      reads.push(key);
      return realGet(key);
    };
    const [s] = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault, continuityTable: TABLE },
      one(["legacyx"]),
    );
    expect(s?.state).toBe("not_connected");
    expect(reads.sort()).toEqual([OWN_API_KEY, "legacyx.token"].sort());
  });

  test("two extensions requiring one connector are merged", async () => {
    const out = await connectorRequirementStatuses({ db: scene.db, vault: scene.vault }, [
      { extensionId: "com.z", connectors: ["github"] },
      { extensionId: "com.b", connectors: ["github", "gmail"] },
      { extensionId: "com.m", connectors: ["github"] },
    ]);
    expect(out.map((s) => [s.connector, s.requiredBy])).toEqual([
      ["github", ["com.b", "com.m", "com.z"]],
      ["gmail", ["com.b"]],
    ]);
  });

  test("a vault read that throws yields unknown for that connector only", async () => {
    const realGet = scene.vault.get.bind(scene.vault);
    scene.vault.get = async (key: string) => {
      if (key === firstKey("github")) throw new Error("vault locked");
      return realGet(key);
    };
    await scene.vault.set(firstKey("gitlab"), "glpat_x");
    synced("gitlab");
    const out = await connectorRequirementStatuses(
      { db: scene.db, vault: scene.vault },
      one(["github", "gitlab"]),
    );
    expect(out.map((s) => [s.connector, s.state, s.fix])).toEqual([
      ["github", "unknown", []],
      ["gitlab", "met", []],
    ]);
  });
});
