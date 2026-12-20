// I66 at the dispatcher (Phase 12 slice 7, U2): a `github.deps.read` action resolves ONLY to the GitHub connector's
// `github_issue_search` tool, bare or as its mesh key, and that key must still be a read of the GitHub server (the
// own-read check); the same keys under an ordinary type are untouched.
import { describe, expect, test } from "bun:test";

import {
  DEPS_READ_ACTION_TYPE,
  DEPS_READ_TOOL_ID,
  isDepsReadActionType,
} from "../engine/deps-read.ts";
import type { PlannedAction } from "../engine/types.ts";
import { createConnectorDispatcher, type McpToolListingClient } from "./registry.ts";

function mapOf(keys: readonly string[]) {
  const ran: string[] = [];
  const tools: Record<string, { execute: (input: unknown) => Promise<unknown> }> = {};
  for (const k of keys) {
    tools[k] = {
      execute: async () => {
        ran.push(k);
        return { from: k };
      },
    };
  }
  const client: McpToolListingClient = { listTools: async () => tools };
  return { d: createConnectorDispatcher(client), ran };
}

const action = (type: string, mcpToolId: string): PlannedAction => ({
  type,
  payload: { mcpToolId, input: { owner: "o", repo: "r", text: "1.2.3" } },
});

const SEARCH_KEY = "github_github_issue_search";

describe("github.deps.read at the dispatcher (I66)", () => {
  test("the type, the tool id and the predicate", () => {
    expect(DEPS_READ_ACTION_TYPE).toBe("github.deps.read");
    expect(DEPS_READ_TOOL_ID).toBe("github_issue_search");
    expect(isDepsReadActionType("github.deps.read")).toBe(true);
    for (const t of [
      "github.deps.read ",
      "GITHUB.deps.read",
      "gitlab.deps.read",
      "github.deps",
      ".deps.read",
    ]) {
      expect(isDepsReadActionType(t), t).toBe(false);
    }
  });

  test("the issue search, as its mesh key or bare, dispatches", async () => {
    const { d, ran } = mapOf([SEARCH_KEY]);
    await expect(d.dispatch(action(DEPS_READ_ACTION_TYPE, SEARCH_KEY))).resolves.toEqual({
      from: SEARCH_KEY,
    });
    await expect(d.dispatch(action(DEPS_READ_ACTION_TYPE, DEPS_READ_TOOL_ID))).resolves.toEqual({
      from: SEARCH_KEY,
    });
    expect(ran).toEqual([SEARCH_KEY, SEARCH_KEY]);
  });

  test("another GitHub READ under it is refused before it runs", async () => {
    const keys = ["github_github_issue_list", "github_github_pr_get", "github_github_repo_list"];
    const { d, ran } = mapOf(keys);
    for (const key of keys) {
      await expect(d.dispatch(action(DEPS_READ_ACTION_TYPE, key))).rejects.toThrow(
        `ERR_DEPS_READ_NOT_ISSUE_SEARCH: action type "github.deps.read" may not dispatch tool "${key}"`,
      );
    }
    expect(ran).toEqual([]);
  });

  test("a GitHub WRITE under it is refused before it runs", async () => {
    const keys = [
      "github_github_issue_create",
      "github_github_pr_merge",
      "github_github_comment_add",
    ];
    const { d, ran } = mapOf(keys);
    for (const key of keys) {
      await expect(d.dispatch(action(DEPS_READ_ACTION_TYPE, key))).rejects.toThrow(
        /ERR_BEFORE_READ_NOT_A_READ|ERR_DEPS_READ_NOT_ISSUE_SEARCH/,
      );
    }
    expect(ran).toEqual([]);
  });

  test("another connector's search under it is refused: it cannot misattribute its egress row", async () => {
    const keys = ["gitlab_gitlab_issue_search", "jira_jira_issue_search"];
    const { d, ran } = mapOf(keys);
    for (const key of keys) {
      await expect(d.dispatch(action(DEPS_READ_ACTION_TYPE, key))).rejects.toThrow(
        /ERR_BEFORE_READ_SERVICE_MISMATCH|ERR_DEPS_READ_NOT_ISSUE_SEARCH/,
      );
    }
    expect(ran).toEqual([]);
  });

  test("the same search key under an ordinary read type is untouched by the guard", async () => {
    const { d, ran } = mapOf([SEARCH_KEY, "github_github_issue_list"]);
    await d.dispatch(action("github.issue.search", SEARCH_KEY));
    await d.dispatch(action("github.issue.list", "github_github_issue_list"));
    expect(ran).toEqual([SEARCH_KEY, "github_github_issue_list"]);
  });
});
