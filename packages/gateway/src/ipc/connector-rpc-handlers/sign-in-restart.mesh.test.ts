/** A new credential reaches a connector whose process is already running, on a real mesh (B88). */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MCPClient } from "@mastra/mcp";

import type { PKCEOptions, PKCEResult } from "../../auth/pkce.ts";
import { LazyDrainTracker } from "../../connectors/lazy-mesh/drain.ts";
import { LAZY_MESH } from "../../connectors/lazy-mesh/keys.ts";
import { LazyConnectorMesh } from "../../connectors/lazy-mesh/mesh.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { createMockVault } from "../../vault/mock.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { authenticateConnector } from "./auth-bundle-restart.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { retireChildrenFor } from "./sign-in-restart.ts";

let base: string;
let db: Database;
let vault: NimbusVault;
let mesh: LazyConnectorMesh;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "nimbus-sign-in-mesh-"));
  db = openMemoryIndexDatabase();
  vault = createMockVault();
  mesh = new LazyConnectorMesh(
    {
      configDir: join(base, "config"),
      dataDir: join(base, "data"),
      logDir: join(base, "log"),
      socketPath: join(base, "sock"),
      extensionsDir: join(base, "ext"),
      tempDir: join(base, "tmp"),
      sandboxDir: join(base, "sandbox"),
      runtimeDir: join(base, "data"),
      baseConfigDir: join(base, "config"),
      profile: { name: "default", separate: false, source: "default" },
    },
    vault,
    {},
  );
});

afterEach(async () => {
  await mesh.disconnect();
  db.close();
  rmSync(base, { recursive: true, force: true });
});

const slots = (): Map<string, { client?: unknown }> =>
  (mesh as unknown as { lazySlots: Map<string, { client?: unknown }> }).lazySlots;

/** Puts a running client into every slot, or the named ones, and returns the ones disconnected so far. */
function runEverySlot(keys: readonly string[] = Object.values(LAZY_MESH)): {
  stopped: string[];
  drains: Map<string, LazyDrainTracker>;
} {
  const stopped: string[] = [];
  const drains = new Map<string, LazyDrainTracker>();
  for (const key of keys) {
    const drain = new LazyDrainTracker();
    drains.set(key, drain);
    slots().set(key, {
      client: {
        listTools: async () => ({}),
        disconnect: async () => void stopped.push(key),
      } as unknown as MCPClient,
      idleTimer: undefined,
      drain,
    } as { client?: unknown });
  }
  return { stopped, drains };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function ctxFor(rec: Record<string, unknown>): ConnectorRpcHandlerContext {
  return {
    rec,
    vault,
    localIndex: new LocalIndex(db),
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: mesh,
    resolveOAuthClientConfig: () => ({ clientId: "client", emptyClientIdMessage: "unused" }),
    runPkceFlow: async (options: PKCEOptions): Promise<PKCEResult> => {
      await vault.set(options.vaultKey ?? `${options.provider}.oauth`, '{"accessToken":"a"}');
      return { accessToken: "a", refreshToken: "r", expiresAt: 1, scopes: ["s"] };
    },
    runCredentialProbe: async () => ({ kind: "valid" }),
  };
}

describe("a new credential stops the process that read the old one", () => {
  test.each([
    ["gitlab", LAZY_MESH.gitlab],
    ["bitbucket", LAZY_MESH.bitbucket],
    ["slack", LAZY_MESH.slack],
    ["linear", LAZY_MESH.linear],
    ["notion", LAZY_MESH.notion],
    ["confluence", LAZY_MESH.confluence],
    ["discord", LAZY_MESH.discord],
    ["jenkins", LAZY_MESH.jenkins],
    ["circleci", LAZY_MESH.circleci],
    ["kubernetes", LAZY_MESH.kubernetes],
    ["apple", LAZY_MESH.apple],
    ["mendeley", LAZY_MESH.mendeley],
    ["workday", LAZY_MESH.workday],
    ["zoom", LAZY_MESH.zoom],
    ["hubspot", LAZY_MESH.hubspot],
    ["miro", LAZY_MESH.miro],
    ["canva", LAZY_MESH.canva],
    ["figma", LAZY_MESH.figma],
    ["salesforce", LAZY_MESH.salesforce],
    ["gmail", LAZY_MESH.googleBundle],
    ["google_meet", LAZY_MESH.googleBundle],
    ["outlook", LAZY_MESH.microsoftBundle],
    ["github", LAZY_MESH.github],
    ["supply_chain", LAZY_MESH.github],
    ["jira", LAZY_MESH.jira],
    ["monday", LAZY_MESH.monday],
    ["azure_devops", LAZY_MESH.azureDevops],
    ["pagerduty", LAZY_MESH.pagerduty],
    ["grafana", LAZY_MESH.phase3Bundle],
    ["aws", LAZY_MESH.aws],
    ["athena", LAZY_MESH.aws],
    ["cloudwatch", LAZY_MESH.aws],
    ["sagemaker", LAZY_MESH.aws],
  ])("%s: %s and nothing else", async (service, slot) => {
    const { stopped } = runEverySlot();
    retireChildrenFor(mesh, [service]);
    await settle();
    expect(stopped).toEqual([slot]);
    expect(slots().has(slot)).toBe(false);
  });

  test("connectors that share a slot stop it once; Obsidian has no credential and keeps running", async () => {
    const { stopped } = runEverySlot();
    retireChildrenFor(mesh, ["gmail", "google_drive", "obsidian"]);
    await settle();
    expect(stopped).toEqual([LAZY_MESH.googleBundle]);
  });

  test("connector.auth with a token does it", async () => {
    const { stopped } = runEverySlot();
    await authenticateConnector(ctxFor({ service: "gitlab", token: "new" }));
    await settle();
    expect(stopped).toEqual([LAZY_MESH.gitlab]);
  });

  test("connector.auth in the browser does it", async () => {
    const { stopped } = runEverySlot();
    await authenticateConnector(ctxFor({ service: "outlook" }));
    await settle();
    expect(stopped).toEqual([LAZY_MESH.microsoftBundle]);
  });

  test("a call in progress ends before its process is stopped", async () => {
    const { stopped, drains } = runEverySlot([LAZY_MESH.gitlab]);
    drains.get(LAZY_MESH.gitlab)?.bump();
    await authenticateConnector(ctxFor({ service: "gitlab", token: "new" }));
    await settle();
    expect(slots().has(LAZY_MESH.gitlab)).toBe(false);
    expect(stopped).toEqual([]);
    drains.get(LAZY_MESH.gitlab)?.drop();
    await settle();
    expect(stopped).toEqual([LAZY_MESH.gitlab]);
  });
});

test("an idle stop that waited for a call does not lose the process started since", async () => {
  const key = LAZY_MESH.gitlab;
  const old = runEverySlot([key]);
  old.drains.get(key)?.bump();
  const { stopLazyClient } = mesh as unknown as { stopLazyClient(key: string): Promise<void> };
  const idleStop = stopLazyClient.call(mesh, key);
  retireChildrenFor(mesh, ["gitlab"]);
  const fresh = runEverySlot([key]);
  const replacement = slots().get(key);
  old.drains.get(key)?.drop();
  await idleStop;
  await settle();
  expect(old.stopped).toEqual([key]);
  expect(slots().get(key)).toBe(replacement);
  await stopLazyClient.call(mesh, key);
  expect(fresh.stopped).toEqual([key]);
});

describe("a process being started while the credential changes", () => {
  /** Holds every Vault read until `release`, runs `start`, and signs in while it waits. */
  async function signInDuring(start: () => Promise<void>, rec: Record<string, unknown>) {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const get = vault.get.bind(vault);
    vault.get = async (key) => {
      const value = await get(key);
      reading.resolve();
      await release.promise;
      return value;
    };
    const spawn = start();
    await reading.promise;
    vault.get = get;
    await authenticateConnector(ctxFor(rec));
    release.resolve();
    await spawn;
  }

  test("is not started with the old one; the next use starts it with the new one", async () => {
    await vault.set("gitlab.pat", "old");
    await signInDuring(() => mesh.ensureGitlabRunning(), { service: "gitlab", token: "new" });
    expect(slots().get(LAZY_MESH.gitlab)?.client).toBeUndefined();
    await mesh.ensureGitlabRunning();
    expect(slots().get(LAZY_MESH.gitlab)?.client).toBeDefined();
  });

  test("a GitHub start that lost does not name the old instance", async () => {
    await vault.set("github.pat", "old");
    await vault.set("github.api_base", "https://old.example.com/api/v3");
    await signInDuring(() => mesh.ensureGithubRunning(), { service: "github", token: "new" });
    expect(slots().get(LAZY_MESH.github)?.client).toBeUndefined();
    expect(mesh.githubInstance()).toBeUndefined();
  });
});
