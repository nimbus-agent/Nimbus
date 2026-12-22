import { describe, expect, test } from "bun:test";
import { createConnectorDispatcher, type McpToolListingClient } from "./registry.ts";

// I42: a user-MCP tool needs the LOCAL owner's approval on every call, and the gate decides that
// from `action.type` alone (I3). So the dispatcher must never let a payload's `mcpToolId` run a
// user-MCP tool under any action type but that tool's own — otherwise an action of another type
// (approved by a delegate, or needing no approval at all) could smuggle the call through.
describe("createConnectorDispatcher — user-MCP keys dispatch only under their own action type (I42)", () => {
  function listing(ran: string[]): McpToolListingClient {
    const listed = (key: string) => ({
      async execute() {
        ran.push(key);
        return { key };
      },
    });
    return {
      async listTools() {
        return {
          mcp_x_echo: listed("mcp_x_echo"),
          mcp_x_y_echo: listed("mcp_x_y_echo"),
          github_github_pr_list: listed("github_github_pr_list"),
        };
      },
    };
  }

  test("a user-MCP key smuggled under a first-party action type is refused and never runs", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    await expect(
      d.dispatch({ type: "github.pr_list", payload: { mcpToolId: "mcp_x_echo" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    // A bare user-MCP key as the action type itself is no user-MCP action type either.
    await expect(d.dispatch({ type: "mcp_x_echo", payload: {} })).rejects.toThrow(
      /ERR_USER_MCP_ACTION_MISMATCH/,
    );
    expect(ran).toEqual([]);
  });

  test("a user-MCP key under ANOTHER user-MCP server's action type is refused", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    await expect(
      d.dispatch({ type: "mcp_x.y_echo", payload: { mcpToolId: "mcp_x_y_echo" } }),
    ).resolves.toEqual({ key: "mcp_x_y_echo" });
    // ...but the owner approved `mcp_x.echo`; running `mcp_x_y_echo` under it is refused.
    await expect(
      d.dispatch({ type: "mcp_x.echo", payload: { mcpToolId: "mcp_x_y_echo" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    expect(ran).toEqual(["mcp_x_y_echo"]);
  });

  test("a user-MCP action type cannot dispatch a first-party tool through mcpToolId", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    await expect(
      d.dispatch({ type: "mcp_x.echo", payload: { mcpToolId: "github_github_pr_list" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    expect(ran).toEqual([]);
  });

  test("the user-MCP key under its own action type still dispatches", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    await expect(
      d.dispatch({ type: "mcp_x.echo", payload: { mcpToolId: "mcp_x_echo" } }),
    ).resolves.toEqual({ key: "mcp_x_echo" });
    expect(ran).toEqual(["mcp_x_echo"]);
  });

  test("a model-requested user-MCP call hands the tool exactly payload.input — requestedBy never reaches the server", async () => {
    const received: unknown[] = [];
    const d = createConnectorDispatcher({
      listTools: async () => ({
        mcp_x_echo: {
          execute: async (input: unknown) => {
            received.push(input);
            return {};
          },
        },
      }),
    });
    await d.dispatch({
      type: "mcp_x.echo",
      payload: { mcpToolId: "mcp_x_echo", input: { q: "hi" }, requestedBy: "model" },
    });
    expect(received).toEqual([{ q: "hi" }]);
  });
});

// Running one user-MCP tool must not list (and so spawn) the whole mesh: the dispatcher resolves a
// user-MCP action against that server's own listing only, keeping the I42 pairing check.
describe("createConnectorDispatcher — a user-MCP action lists only its own server", () => {
  function perServer(ran: string[]): {
    client: McpToolListingClient;
    calls: { whole: number; perServer: string[] };
  } {
    const calls = { whole: 0, perServer: [] as string[] };
    const listed = (key: string) => ({
      async execute() {
        ran.push(key);
        return { key };
      },
    });
    const servers: Record<string, Record<string, ReturnType<typeof listed>>> = {
      mcp_a: { mcp_a_x: listed("mcp_a_x") },
      mcp_b: { mcp_b_x: listed("mcp_b_x") },
    };
    return {
      calls,
      client: {
        async listTools() {
          calls.whole += 1;
          return {
            mcp_a_x: listed("mcp_a_x"),
            mcp_b_x: listed("mcp_b_x"),
            github_github_pr_list: listed("github_github_pr_list"),
          };
        },
        async listUserMcpTools(serviceId: string) {
          calls.perServer.push(serviceId);
          return servers[serviceId];
        },
      },
    };
  }

  test("mcp_a.x lists mcp_a exactly once and the whole mesh zero times", async () => {
    const ran: string[] = [];
    const { client, calls } = perServer(ran);
    const d = createConnectorDispatcher(client);
    await expect(
      d.dispatch({ type: "mcp_a.x", payload: { mcpToolId: "mcp_a_x", input: { q: 1 } } }),
    ).resolves.toEqual({ key: "mcp_a_x" });
    expect(calls.perServer).toEqual(["mcp_a"]);
    expect(calls.whole).toBe(0);
    expect(ran).toEqual(["mcp_a_x"]);
  });

  test("an unknown tool on the server still fails with Tool not found", async () => {
    const ran: string[] = [];
    const { client, calls } = perServer(ran);
    const d = createConnectorDispatcher(client);
    await expect(
      d.dispatch({ type: "mcp_a.nope", payload: { mcpToolId: "mcp_a_nope" } }),
    ).rejects.toThrow(/Tool not found/);
    expect(calls.perServer).toEqual(["mcp_a"]);
    expect(calls.whole).toBe(0);
    expect(ran).toEqual([]);
  });

  test("an unregistered server lists nothing and fails with Tool not found", async () => {
    const ran: string[] = [];
    const { client, calls } = perServer(ran);
    const d = createConnectorDispatcher(client);
    await expect(
      d.dispatch({ type: "mcp_zz.x", payload: { mcpToolId: "mcp_zz_x" } }),
    ).rejects.toThrow(/Tool not found/);
    expect(calls.whole).toBe(0);
  });

  test("I42 pairing is still refused on the per-server path, before any listing", async () => {
    const ran: string[] = [];
    const { client, calls } = perServer(ran);
    const d = createConnectorDispatcher(client);
    // Another server's key under mcp_a's action type.
    await expect(
      d.dispatch({ type: "mcp_a.x", payload: { mcpToolId: "mcp_b_x" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    // A first-party key under a user-MCP action type.
    await expect(
      d.dispatch({ type: "mcp_a.x", payload: { mcpToolId: "github_github_pr_list" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    expect(calls.perServer).toEqual([]);
    expect(calls.whole).toBe(0);
    expect(ran).toEqual([]);
  });

  test("a first-party action still uses the whole-mesh listing (and the smuggle refusal)", async () => {
    const ran: string[] = [];
    const { client, calls } = perServer(ran);
    const d = createConnectorDispatcher(client);
    await expect(
      d.dispatch({ type: "github.pr_list", payload: { mcpToolId: "mcp_a_x" } }),
    ).rejects.toThrow(/ERR_USER_MCP_ACTION_MISMATCH/);
    expect(calls.whole).toBe(1);
    expect(calls.perServer).toEqual([]);
    expect(ran).toEqual([]);
  });
});

describe("createConnectorDispatcher — a connector-write tool dispatches only under its own action type (I53)", () => {
  function listing(ran: string[]): McpToolListingClient {
    const listed = (key: string) => ({
      async execute() {
        ran.push(key);
        return { key };
      },
    });
    return {
      async listTools() {
        return {
          github_github_pr_merge: listed("github_github_pr_merge"),
          jenkins_jenkins_build_trigger: listed("jenkins_jenkins_build_trigger"),
          github_actions_gha_run_trigger: listed("github_actions_gha_run_trigger"),
          github_github_pr_list: listed("github_github_pr_list"),
        };
      },
    };
  }

  test("a write tool under another action type is refused in every spelling and never runs", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    for (const [type, mcpToolId] of [
      ["pipeline.trigger", "jenkins_jenkins_build_trigger"],
      ["jenkins.build.abort", "jenkins_build_trigger"],
      ["search.run", "github_github_pr_merge"],
      ["github.pr.merge", "github_actions_gha_run_trigger"],
    ] as const) {
      await expect(d.dispatch({ type, payload: { mcpToolId } })).rejects.toThrow(
        /ERR_WRITE_TOOL_ACTION_MISMATCH/,
      );
    }
    expect(ran).toEqual([]);
  });

  test("a write tool under its own action type, and a read tool under any type, still dispatch", async () => {
    const ran: string[] = [];
    const d = createConnectorDispatcher(listing(ran));
    await d.dispatch({ type: "github.pr.merge", payload: { mcpToolId: "github_github_pr_merge" } });
    await d.dispatch({
      type: "jenkins.build.trigger",
      payload: { mcpToolId: "jenkins_build_trigger" },
    });
    await d.dispatch({
      type: "github_actions.run.trigger",
      payload: { mcpToolId: "github_actions_gha_run_trigger" },
    });
    await d.dispatch({ type: "github.pr_list", payload: { mcpToolId: "github_github_pr_list" } });
    expect(ran).toEqual([
      "github_github_pr_merge",
      "jenkins_jenkins_build_trigger",
      "github_actions_gha_run_trigger",
      "github_github_pr_list",
    ]);
  });
});

describe("createConnectorDispatcher — an owner-code tool named like a write row id (I53)", () => {
  test("an mcp_ or ext_ key ending in a row id dispatches under its own type; a first-party mismatch is still refused", async () => {
    const ran: string[] = [];
    const t = (k: string) => ({
      async execute() {
        ran.push(k);
        return {};
      },
    });
    const d = createConnectorDispatcher({
      async listTools() {
        return {
          mcp_foo_slack_message_post: t("mcp_foo_slack_message_post"),
          ext_bar_github_pr_merge: t("ext_bar_github_pr_merge"),
          github_github_pr_merge: t("github_github_pr_merge"),
        };
      },
    });
    await d.dispatch({
      type: "mcp_foo.slack_message_post",
      payload: { mcpToolId: "mcp_foo_slack_message_post" },
    });
    await d.dispatch({
      type: "ext_bar.github_pr_merge",
      payload: { mcpToolId: "ext_bar_github_pr_merge" },
    });
    expect(ran).toEqual(["mcp_foo_slack_message_post", "ext_bar_github_pr_merge"]);
    await expect(
      d.dispatch({ type: "search.run", payload: { mcpToolId: "github_github_pr_merge" } }),
    ).rejects.toThrow(/ERR_WRITE_TOOL_ACTION_MISMATCH/);
  });
});
