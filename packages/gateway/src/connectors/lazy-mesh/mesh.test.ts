import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";

import { agentRequestContext } from "../../engine/agent-request-context.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH, userMcpMeshKey } from "./keys.ts";
import { createLazyConnectorMesh, LazyConnectorMesh } from "./mesh.ts";
import { asPrivate, makeFakeMcpClient, setupMeshTests } from "./testing/mesh.test-helpers.ts";

const fixture = setupMeshTests();
const { makePaths } = fixture;

describe("LazyConnectorMesh constructor", () => {
  test("constructs without throwing using only vault + paths", () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    expect(fixture.mesh).toBeInstanceOf(LazyConnectorMesh);
  });

  test("getToolsEpoch starts at 0", () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    expect(fixture.mesh.getToolsEpoch()).toBe(0);
  });

  test("accepts optional inactivityMs + listUserMcpConnectors", () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      inactivityMs: 60_000,
      listUserMcpConnectors: () => [],
    });
    expect(fixture.mesh.getToolsEpoch()).toBe(0);
  });

  test("accepts optional auditDb + logger + obsidianVaultPaths", () => {
    const noopLogger = { warn: () => {} };
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      logger: noopLogger,
      obsidianVaultPaths: [],
    });
    expect(fixture.mesh.getToolsEpoch()).toBe(0);
  });
});

describe("createLazyConnectorMesh", () => {
  test("returns a LazyConnectorMesh instance", async () => {
    fixture.mesh = await createLazyConnectorMesh(makePaths(), createMockVault());
    expect(fixture.mesh).toBeInstanceOf(LazyConnectorMesh);
  });
});

/**
 * Every `ensure<Service>Running` delegator resolves to a no-op when the vault holds no key
 * for that service. Table-driven because the assertion is identical for all 18 — the only
 * thing under test is that the delegator exists and short-circuits.
 */
const ENSURE_DELEGATORS: ReadonlyArray<readonly [string, (m: LazyConnectorMesh) => Promise<void>]> =
  [
    ["ensurePhase3BundleRunning", (m) => m.ensurePhase3BundleRunning()],
    ["ensureGoogleDriveRunning", (m) => m.ensureGoogleDriveRunning()],
    ["ensureGithubRunning", (m) => m.ensureGithubRunning()],
    ["ensureGitlabRunning", (m) => m.ensureGitlabRunning()],
    ["ensureBitbucketRunning", (m) => m.ensureBitbucketRunning()],
    ["ensureSlackRunning", (m) => m.ensureSlackRunning()],
    ["ensureLinearRunning", (m) => m.ensureLinearRunning()],
    ["ensureJiraRunning", (m) => m.ensureJiraRunning()],
    ["ensureNotionRunning", (m) => m.ensureNotionRunning()],
    ["ensureMendeleyRunning", (m) => m.ensureMendeleyRunning()],
    ["ensureAppleRunning", (m) => m.ensureAppleRunning()],
    ["ensureObsidianRunning", (m) => m.ensureObsidianRunning()],
    ["ensureConfluenceRunning", (m) => m.ensureConfluenceRunning()],
    ["ensureDiscordRunning", (m) => m.ensureDiscordRunning()],
    ["ensureJenkinsRunning", (m) => m.ensureJenkinsRunning()],
    ["ensureCircleciRunning", (m) => m.ensureCircleciRunning()],
    ["ensurePagerdutyRunning", (m) => m.ensurePagerdutyRunning()],
    ["ensureKubernetesRunning", (m) => m.ensureKubernetesRunning()],
  ];

describe("ensure<Service>Running delegators (no vault keys → all no-op)", () => {
  beforeEach(() => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
  });

  test.each(ENSURE_DELEGATORS)("%s is a no-op without vault keys", async (_name, run) => {
    await expect(run(fixture.mesh!)).resolves.toBeUndefined();
  });
});

describe("user-mcp + extension lifecycle (no rows)", () => {
  test("ensureUserMcpRunning is a no-op when service id has no row", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [],
    });
    await expect(fixture.mesh.ensureUserMcpRunning("nonexistent")).resolves.toBeUndefined();
  });

  test("stopExtensionClient on unknown id is a no-op", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    await expect(fixture.mesh.stopExtensionClient("unknown.ext")).resolves.toBeUndefined();
  });
});

/** Plants `client` as a running built-in slot, the first in slot order. */
function plantSlot(m: LazyConnectorMesh, client: ReturnType<typeof makeFakeMcpClient>): void {
  asPrivate(m).lazySlots.set(LAZY_MESH.googleBundle, {
    client: client as unknown as import("@mastra/mcp").MCPClient,
    idleTimer: undefined,
    drain: new LazyDrainTracker(),
  });
}

describe("disconnect with no active slots", () => {
  test("disconnect after construction is clean, and a second one is too", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    await expect(fixture.mesh.disconnect()).resolves.toBeUndefined();
    // Idempotent: a second disconnect on an already-torn-down mesh must also be a no-op.
    await expect(fixture.mesh.disconnect()).resolves.toBeUndefined();
    fixture.mesh = undefined;
  });
});

describe("listToolsForDispatcher merges builtin and user slot tools", () => {
  test("with one slot → returns its wrapped tools, no other entries", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    const fsClient = makeFakeMcpClient({
      tools: {
        fs_read: {
          execute: async (_i: unknown): Promise<unknown> => ({ ok: true, body: "hello" }),
        },
      },
    });
    plantSlot(fixture.mesh, fsClient);

    const merged = await fixture.mesh.listToolsForDispatcher();

    expect(Object.keys(merged).sort((a, b) => a.localeCompare(b))).toEqual(["fs_read"]);
    const fsRead = merged["fs_read"];
    if (fsRead?.execute === undefined) throw new Error("fs_read missing");
    const result = (await fsRead.execute({}, undefined)) as { ok: boolean };
    expect(result.ok).toBe(true);
  });

  test("merges two builtin lazy slots without collision; refcount wrap applied", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    const fsClient = makeFakeMcpClient({
      tools: {
        fs_list: { execute: async (): Promise<unknown> => ({ files: [] }) },
      },
    });
    plantSlot(fixture.mesh, fsClient);

    const ghDrain = new LazyDrainTracker();
    const ghClient = makeFakeMcpClient({
      tools: {
        gh_repos: {
          execute: async (): Promise<unknown> => ({ repos: ["alpha", "beta"] }),
        },
      },
    });
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.github, {
      client: ghClient as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: ghDrain,
    });

    const merged = await fixture.mesh.listToolsForDispatcher();

    expect(Object.keys(merged).sort((a, b) => a.localeCompare(b))).toEqual(["fs_list", "gh_repos"]);

    const ghReposExec = merged["gh_repos"]?.execute;
    if (ghReposExec === undefined) throw new Error("gh_repos missing");
    expect(ghDrain.count).toBe(0);
    const pending = ghReposExec({}, undefined);
    expect(ghDrain.count).toBe(1);
    const out = (await pending) as { repos: string[] };
    expect(out.repos).toEqual(["alpha", "beta"]);
    expect(ghDrain.count).toBe(0);
  });

  test("lists the tools of every slot, in the order of LAZY_MESH", async () => {
    const mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    fixture.mesh = mesh;
    for (const slot of Object.values(LAZY_MESH)) {
      const client = makeFakeMcpClient({ tools: { [`tool of ${slot}`]: {} } });
      asPrivate(mesh).lazySlots.set(slot, {
        client: client as unknown as import("@mastra/mcp").MCPClient,
        idleTimer: undefined,
        drain: new LazyDrainTracker(),
      });
    }

    const merged = await mesh.listToolsForDispatcher();

    expect(Object.keys(merged)).toEqual(Object.values(LAZY_MESH).map((slot) => `tool of ${slot}`));
  });

  test("merges user-mcp slot tools when key starts with mesh:user: prefix", async () => {
    const rows = [
      {
        service_id: "mcp_custom",
        command: "/bin/echo",
        args_json: "[]",
        created_at: 0,
        read_paths_json: "[]",
        net_hosts_json: "[]",
        model_access: 0,
        write_paths_json: "[]",
      },
    ];
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => rows,
    });
    plantSlot(fixture.mesh, makeFakeMcpClient({ tools: {} }));

    const userClient = makeFakeMcpClient({
      tools: { mcp_custom_ping: { execute: async (): Promise<unknown> => "pong" } },
    });
    asPrivate(fixture.mesh).lazySlots.set(userMcpMeshKey("mcp_custom"), {
      client: userClient as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    const merged = await fixture.mesh.listToolsForDispatcher();

    expect(Object.keys(merged)).toContain("mcp_custom_ping");
  });

  test("buildSlotForToolMap swallows listTools errors from disappearing slots", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    plantSlot(
      fixture.mesh,
      makeFakeMcpClient({
        tools: { fs_ok: { execute: async (): Promise<unknown> => "ok" } },
      }),
    );

    const flakyClient = makeFakeMcpClient({ tools: {}, listToolsThrows: false });
    let calls = 0;
    flakyClient.listTools = async (): Promise<
      Record<string, { execute?: (i: unknown, c?: unknown) => Promise<unknown> }>
    > => {
      calls += 1;
      if (calls === 1) return {};
      throw new Error("slot vanished mid-collection");
    };
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.slack, {
      client: flakyClient as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    const merged = await fixture.mesh.listToolsForDispatcher();

    expect(Object.keys(merged).sort((a, b) => a.localeCompare(b))).toEqual(["fs_ok"]);
  });
});

describe("listTools wraps every result in the I11 envelope", () => {
  test("envelope present on the LLM-facing tool result — regression guard for I11", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    plantSlot(
      fixture.mesh,
      makeFakeMcpClient({
        tools: {
          filesystem_read: {
            execute: async (): Promise<unknown> => ({ data: "hello world" }),
          },
        },
      }),
    );

    const merged = await fixture.mesh.listTools();
    const exec = merged["filesystem_read"]?.execute;
    if (exec === undefined) throw new Error("filesystem_read missing");

    const envelope = (await exec({}, undefined)) as string;

    expect(typeof envelope).toBe("string");
    expect(envelope.startsWith("<tool_output ")).toBe(true);
    expect(envelope.endsWith("</tool_output>")).toBe(true);
    expect(envelope).toContain('service="filesystem"');
    expect(envelope).toContain('tool="filesystem_read"');
    expect(envelope).toContain('{"data":"hello world"}');
  });

  test("envelope wraps a thrown tool error AND re-throws (envelope is forensic-only)", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    plantSlot(
      fixture.mesh,
      makeFakeMcpClient({
        tools: {
          filesystem_boom: {
            execute: async (): Promise<unknown> => {
              throw new Error("kaboom");
            },
          },
        },
      }),
    );

    const merged = await fixture.mesh.listTools();
    const exec = merged["filesystem_boom"]?.execute;
    if (exec === undefined) throw new Error("filesystem_boom missing");

    await expect(exec({}, undefined)).rejects.toThrow(/kaboom/);
  });

  test("when auditDb is provided, both success and error paths write tool_call_log rows", async () => {
    const auditDb = new Database(":memory:");
    LocalIndex.ensureSchema(auditDb);

    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), { auditDb });
    plantSlot(
      fixture.mesh,
      makeFakeMcpClient({
        tools: {
          github_pr_list: {
            execute: async (): Promise<unknown> => ({ prs: [] }),
          },
          github_pr_get: {
            execute: async (): Promise<unknown> => {
              throw new Error("not found");
            },
          },
        },
      }),
    );

    await agentRequestContext.run({ sessionId: "session-xyz" }, async () => {
      const merged = await fixture.mesh!.listTools();
      const list = merged["github_pr_list"]?.execute;
      const get = merged["github_pr_get"]?.execute;
      if (list === undefined || get === undefined) throw new Error("tool missing");
      await list({}, undefined);
      await expect(get({}, undefined)).rejects.toThrow(/not found/);
    });

    const rows = auditDb
      .query(
        "SELECT session_id, tool_id, service, status, result_envelope FROM tool_call_log ORDER BY id",
      )
      .all() as Array<{
      session_id: string | null;
      tool_id: string;
      service: string;
      status: "ok" | "error";
      result_envelope: string;
    }>;

    expect(rows).toHaveLength(2);
    const [ok, err] = rows;
    if (ok === undefined || err === undefined) throw new Error("rows missing");

    expect(ok.tool_id).toBe("github_pr_list");
    expect(ok.service).toBe("github");
    expect(ok.status).toBe("ok");
    expect(ok.session_id).toBe("session-xyz");
    expect(ok.result_envelope).toContain('<tool_output service="github"');

    expect(err.tool_id).toBe("github_pr_get");
    expect(err.service).toBe("github");
    expect(err.status).toBe("error");
    expect(err.result_envelope).toContain('"error"');

    auditDb.close();
  });
});

describe("scheduleLazyDisconnect + stopLazyClient drain semantics", () => {
  test("scheduling then immediately stopping a slot drains 0-count cleanly", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), { inactivityMs: 50 });
    const fake = makeFakeMcpClient({ tools: {} });
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.linear, {
      client: fake as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    await fixture.mesh.disconnect();
    expect(fake.disconnectCalls).toBe(1);
  });

  test("disconnect() on a slot with in-flight drain awaits the drain before disconnect", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    const drain = new LazyDrainTracker();
    const fake = makeFakeMcpClient({ tools: {} });
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.jira, {
      client: fake as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain,
    });

    drain.bump();

    const stopP = fixture.mesh.disconnect();
    await new Promise<void>((r) => setTimeout(r, 5));
    expect(fake.disconnectCalls).toBe(0);

    drain.drop();
    await stopP;
    expect(fake.disconnectCalls).toBe(1);
  });

  test("stopLazyClient swallows disconnect() failures", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    const fake = makeFakeMcpClient({ tools: {}, disconnectThrows: true });
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.notion, {
      client: fake as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    await fixture.mesh.disconnect();
    expect(fake.disconnectCalls).toBe(1);
  });

  test("getToolsEpoch increments after a slot teardown", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    asPrivate(fixture.mesh).lazySlots.set(LAZY_MESH.discord, {
      client: makeFakeMcpClient({ tools: {} }) as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    expect(fixture.mesh.getToolsEpoch()).toBe(0);
    await fixture.mesh.disconnect();
    expect(fixture.mesh.getToolsEpoch()).toBeGreaterThanOrEqual(1);
  });

  test("stopExtensionClient against a registered user-mesh slot tears it down", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault());
    const extId = "my.extension";
    const fake = makeFakeMcpClient({ tools: {} });
    asPrivate(fixture.mesh).lazySlots.set(userMcpMeshKey(extId), {
      client: fake as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    await fixture.mesh.stopExtensionClient(extId);

    expect(fake.disconnectCalls).toBe(1);
    expect(asPrivate(fixture.mesh).lazySlots.has(userMcpMeshKey(extId))).toBe(false);
    fixture.mesh = undefined;
  });
});
