// Phase 12 slice 7 (U14, Task 7.6): the pinned `@nimbus-dev/connectors` must carry `github_issue_search`, and the
// input the deps-update reader (I66) sends must pass that tool's own schema. The reader's tests fake the connector;
// this is the contract check against the installed package, so a pin that drops the tool or changes its input fails
// here, not on a user's first `nimbus deps update`.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { readUpstreamIssues } from "../agents/_lib/deps-upstream.ts";
import type { PlannedAction } from "../engine/types.ts";
import { installedConnectorsPackageRoot } from "./testing/connector-write-registrations.ts";
import { installedConnectorSource } from "./testing/installed-connector-source.ts";

const GITHUB_SRC = join(installedConnectorsPackageRoot(), "connectors", "github", "src");

/** The reader's action for one plain request, captured from a fake executor. */
async function readerAction(): Promise<PlannedAction> {
  const seen: PlannedAction[] = [];
  await readUpstreamIssues([{ sourceRepoUrl: "https://github.com/lodash/lodash", to: "4.17.21" }], {
    mode: "live",
    deps: {
      execute: async (a) => {
        seen.push(a);
        return {
          status: "ok",
          result: { total_count: 0, incomplete_results: false, items: [] },
        } as never;
      },
      githubIsDotcom: async () => true,
      ownRepos: () => new Set(),
      nowMs: () => 0,
      deadlineMs: 15_000,
    },
  });
  const action = seen[0];
  if (action === undefined) throw new Error("the reader made no call");
  return action;
}

describe("github_issue_search in the installed connectors package", () => {
  test("the GitHub connector registers the tool (the registration call, not only the name)", () => {
    // Block comments and whole-line comments out first: a commented-out `reg(` call still carries the name.
    const tools = installedConnectorSource("github")
      .replaceAll(/\/\*[\s\S]*?\*\//g, "")
      .replaceAll(/^\s*\/\/.*$/gm, "");
    expect(tools).toMatch(/\breg\(\s*"github_issue_search"\s*,/);
  });

  test("the reader's input passes the installed tool's schema, with no key the tool does not declare", async () => {
    const mod = (await import(pathToFileURL(join(GITHUB_SRC, "issue-search.ts")).href)) as {
      issueSearchFields: z.ZodRawShape;
    };
    const schema = z
      .object({ owner: z.string(), repo: z.string(), ...mod.issueSearchFields })
      .strict();
    const action = await readerAction();
    expect(action.payload?.["mcpToolId"]).toBe("github_github_issue_search");
    expect(schema.safeParse(action.payload?.["input"]).success).toBe(true);
  });

  test("the installed schema still refuses a text that could leave its quotes (the reader relies on it too)", async () => {
    const mod = (await import(pathToFileURL(join(GITHUB_SRC, "issue-search.ts")).href)) as {
      issueSearchFields: z.ZodRawShape;
    };
    const schema = z
      .object({ owner: z.string(), repo: z.string(), ...mod.issueSearchFields })
      .strict();
    for (const text of ['1.0" repo:evil/x', "1.0\\", "1.0\n", "1.0\u202e"]) {
      expect(schema.safeParse({ owner: "a", repo: "b", text }).success).toBe(false);
    }
  });
});
