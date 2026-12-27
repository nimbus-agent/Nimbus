/** Which actions look their tool up on their own connector, and which list the whole mesh (B100). */
import { describe, expect, test } from "bun:test";
import type { PlannedAction } from "../engine/types.ts";
import { CONNECTOR_WRITE_ROWS } from "./connector-writes/index.ts";
import { mcpClientToolKey, meshServerForToolKey } from "./lazy-mesh/tool-map.ts";
import { ownConnectorServiceOf } from "./own-connector-service.ts";
import { createConnectorDispatcher, meshDispatcherClient } from "./registry.ts";

type Tools = Record<string, { execute: () => Promise<unknown> }>;

const tool = (answer: string) => ({ execute: async () => answer });
const act = (type: string, mcpToolId: string): PlannedAction => ({
  type,
  payload: { mcpToolId, input: {} },
});

function dispatcher(own: Readonly<Record<string, Tools | undefined>>, whole: Tools = {}) {
  const listed: string[] = [];
  const connectors = createConnectorDispatcher(
    meshDispatcherClient({
      listToolsForDispatcher: async () => {
        listed.push("whole mesh");
        return whole;
      },
      getToolsEpoch: () => 0,
      listOwnerCodeServerToolsForDispatcher: async () => undefined,
      listFirstPartyToolsForDispatcher: async (service) => {
        listed.push(service);
        return own[service];
      },
    }),
  );
  return { connectors, listed };
}

const JIRA = {
  jira_jira_issue_create: tool("created"),
  jira_jira_issue_get: tool("read"),
};

describe("createConnectorDispatcher: one connector for one write", () => {
  test("a write and the read in its approval start their own connector only", async () => {
    const { connectors, listed } = dispatcher({ jira: JIRA });
    const read = act("jira.before.read", "jira_issue_get");
    await connectors.ready?.(read);
    expect(await connectors.dispatch(read)).toBe("read");
    expect(await connectors.dispatch(act("jira.issue.create", "jira_issue_create"))).toBe(
      "created",
    );
    expect(listed).toEqual(["jira", "jira", "jira"]);
  });

  test("so does a write's prepare step", async () => {
    const own = { github_github_commit_prepare: tool("prepared") };
    const { connectors, listed } = dispatcher({ github: own });
    const step = act("github.write.prepare", "github_commit_prepare");
    expect(await connectors.dispatch(step)).toBe("prepared");
    expect(listed).toEqual(["github"]);
  });

  test("a tool the connector does not have is not looked for in the others", async () => {
    const { connectors, listed } = dispatcher({ jira: {} }, JIRA);
    await expect(
      connectors.dispatch(act("jira.issue.create", "jira_issue_create")),
    ).rejects.toThrow("Tool not found");
    expect(listed).toEqual(["jira"]);
  });

  test("another server's tool under a write's type is refused and starts nothing else", async () => {
    const { connectors, listed } = dispatcher({ jira: JIRA }, { slack_x: tool("sent") });
    await expect(connectors.dispatch(act("jira.issue.create", "slack_x"))).rejects.toThrow();
    await expect(connectors.dispatch(act("jira.before.read", "slack_x"))).rejects.toThrow();
    expect(listed).toEqual(["jira", "jira"]);
  });

  test("a write's type still runs only its own tool of that server", async () => {
    const { connectors } = dispatcher({ jira: { ...JIRA, jira_jira_issue_transition: tool("!") } });
    await expect(
      connectors.dispatch(act("jira.issue.create", "jira_issue_transition")),
    ).rejects.toThrow("ERR_WRITE_TOOL_ACTION_MISMATCH");
    await expect(connectors.dispatch(act("jira.before.read", "jira_issue_create"))).rejects.toThrow(
      "ERR_BEFORE_READ_NOT_A_READ",
    );
  });

  test("a service that asks for the whole listing gets it, and so does every other action", async () => {
    const { connectors, listed } = dispatcher({}, JIRA);
    expect(await connectors.dispatch(act("jira.issue.create", "jira_issue_create"))).toBe(
      "created",
    );
    expect(listed).toEqual(["jira", "whole mesh"]);
    expect(ownConnectorServiceOf("jira.issue.search")).toBeUndefined();
    await connectors.ready?.();
    expect(listed).toEqual(["jira", "whole mesh"]);
  });

  test("every write row's tool belongs to the server its type names", () => {
    for (const row of CONNECTOR_WRITE_ROWS) {
      const service = ownConnectorServiceOf(row.actionType) ?? "";
      expect(meshServerForToolKey(mcpClientToolKey(service, row.toolId)), row.toolId).toBe(service);
    }
  });
});
