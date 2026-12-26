import { describe, expect, test } from "bun:test";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH, userMcpMeshKey } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import { asPrivate, makeFakeMcpClient, setupMeshTests } from "./testing/mesh.test-helpers.ts";

const fixture = setupMeshTests();
const { makePaths } = fixture;

describe("ensureUserMcpRunning constructs a slot when a matching row exists", () => {
  test("matching service_id → MCPClient is constructed and tools epoch bumps", async () => {
    const rows = [
      {
        service_id: "mcp_unit_test",
        command: "/bin/echo",
        args_json: '["arg1"]',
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

    const epochBefore = fixture.mesh.getToolsEpoch();
    await fixture.mesh.ensureUserMcpRunning("mcp_unit_test");
    expect(fixture.mesh.getToolsEpoch()).toBe(epochBefore + 1);

    expect(asPrivate(fixture.mesh).lazySlots.has(userMcpMeshKey("mcp_unit_test"))).toBe(true);
  });

  test("matching service_id but row.args_json malformed → no slot, no throw", async () => {
    const rows = [
      {
        service_id: "mcp_bad_args",
        command: "/bin/echo",
        args_json: "not-json",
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

    const epochBefore = fixture.mesh.getToolsEpoch();
    await fixture.mesh.ensureUserMcpRunning("mcp_bad_args");
    expect(fixture.mesh.getToolsEpoch()).toBe(epochBefore);
  });
});

describe("listUserMcpTools lists ONE user slot, never the merged map", () => {
  function userRow(serviceId: string) {
    return {
      service_id: serviceId,
      command: "/bin/echo",
      args_json: "[]",
      created_at: 0,
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 0,
      write_paths_json: "[]",
    };
  }

  test("no row for the id → undefined (and no slot is listed)", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [],
    });
    expect(await fixture.mesh.listUserMcpTools("mcp_missing")).toBeUndefined();
  });

  test("registered id → that slot's tools only, not another user slot's or a built-in's", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [userRow("mcp_a"), userRow("mcp_b")],
    });
    const echo = async (): Promise<unknown> => "echo";
    const fakeA = makeFakeMcpClient({ tools: { mcp_a_echo: { execute: echo } } });
    const fakeB = makeFakeMcpClient({ tools: { mcp_b_other: { execute: echo } } });
    const fakeDiscord = makeFakeMcpClient({ tools: { discord_send: { execute: echo } } });
    for (const [key, fake] of [
      [userMcpMeshKey("mcp_a"), fakeA],
      [userMcpMeshKey("mcp_b"), fakeB],
      [LAZY_MESH.discord, fakeDiscord],
    ] as const) {
      asPrivate(fixture.mesh).lazySlots.set(key, {
        client: fake as unknown as import("@mastra/mcp").MCPClient,
        idleTimer: undefined,
        drain: new LazyDrainTracker(),
      });
    }

    const tools = await fixture.mesh.listUserMcpTools("mcp_a");
    expect(Object.keys(tools ?? {})).toEqual(["mcp_a_echo"]);
    expect(fakeA.listToolsCalls).toBe(1);
    expect(fakeB.listToolsCalls).toBe(0);
    expect(fakeDiscord.listToolsCalls).toBe(0);
  });
});

describe("listUserMcpToolsForDispatcher lists ONE slot and keeps its drain refcount", () => {
  function userRow(serviceId: string) {
    return {
      service_id: serviceId,
      command: "/bin/echo",
      args_json: "[]",
      created_at: 0,
      read_paths_json: "[]",
      net_hosts_json: "[]",
      model_access: 0,
      write_paths_json: "[]",
    };
  }

  test("no row for the id → undefined", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [],
    });
    expect(await fixture.mesh.listUserMcpToolsForDispatcher("mcp_missing")).toBeUndefined();
  });

  test("registered id → its own tools, wrapped so an in-flight call holds the slot's drain", async () => {
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [userRow("mcp_a"), userRow("mcp_b")],
    });
    const drain = new LazyDrainTracker();
    let countDuringCall = -1;
    const fakeA = makeFakeMcpClient({
      tools: {
        mcp_a_echo: {
          execute: async (): Promise<unknown> => {
            countDuringCall = drain.count;
            return "echo";
          },
        },
      },
    });
    const fakeB = makeFakeMcpClient({
      tools: { mcp_b_other: { execute: async (): Promise<unknown> => "b" } },
    });
    asPrivate(fixture.mesh).lazySlots.set(userMcpMeshKey("mcp_a"), {
      client: fakeA as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain,
    });
    asPrivate(fixture.mesh).lazySlots.set(userMcpMeshKey("mcp_b"), {
      client: fakeB as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });

    const tools = await fixture.mesh.listUserMcpToolsForDispatcher("mcp_a");
    expect(Object.keys(tools ?? {})).toEqual(["mcp_a_echo"]);
    expect(fakeA.listToolsCalls).toBe(1);
    expect(fakeB.listToolsCalls).toBe(0);
    expect(await tools?.["mcp_a_echo"]?.execute?.({})).toBe("echo");
    expect(countDuringCall).toBe(1);
    expect(drain.count).toBe(0);
  });
});

describe("listUserMcpTools waits for the boot-revoke gate", () => {
  test("no user slot is listed until the gate settles", async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((r) => {
      open = r;
    });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      listUserMcpConnectors: () => [
        {
          service_id: "mcp_a",
          command: "/bin/echo",
          args_json: "[]",
          created_at: 0,
          read_paths_json: "[]",
          net_hosts_json: "[]",
          model_access: 0,
          write_paths_json: "[]",
        },
      ],
      filesystemSpawnGate: gate,
    });
    const fakeA = makeFakeMcpClient({
      tools: { mcp_a_echo: { execute: async (): Promise<unknown> => "echo" } },
    });
    asPrivate(fixture.mesh).lazySlots.set(userMcpMeshKey("mcp_a"), {
      client: fakeA as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });
    const pending = fixture.mesh.listUserMcpToolsForDispatcher("mcp_a");
    await Promise.resolve();
    await Promise.resolve();
    expect(fakeA.listToolsCalls).toBe(0);
    open();
    expect(Object.keys((await pending) ?? {})).toEqual(["mcp_a_echo"]);
    expect(fakeA.listToolsCalls).toBe(1);
  });
});

test("userMcpServerListsNoTools: true only when a running server answers with an empty list", async () => {
  fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
    listUserMcpConnectors: () => [],
  });
  const mesh = fixture.mesh;
  expect(await mesh.userMcpServerListsNoTools("mcp_a")).toBe(false);
  const answer = async (tools: object, errors: object): Promise<boolean> => {
    asPrivate(mesh).lazySlots.set(userMcpMeshKey("mcp_a"), {
      client: {
        listToolsWithErrors: async () => ({ tools, errors }),
        disconnect: async () => {},
      } as unknown as import("@mastra/mcp").MCPClient,
      idleTimer: undefined,
      drain: new LazyDrainTracker(),
    });
    return await mesh.userMcpServerListsNoTools("mcp_a");
  };
  expect(await answer({}, {})).toBe(true);
  expect(await answer({}, { mcp_a: "could not be started" })).toBe(false);
  expect(await answer({ mcp_a_echo: {} }, {})).toBe(false);
});
