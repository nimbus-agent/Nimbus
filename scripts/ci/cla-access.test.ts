import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/**
 * Who `cla.yml` lets through without a signature, and what it hands to the third-party action.
 *
 * Anyone's pull request starts this workflow, with our secrets. Until 2026-12-28 the action got a token with every
 * permission of the CLA app, for this repository too, and `bot*` exempted everybody with "bot" in the login.
 */

interface Step {
  readonly uses?: string;
  readonly with?: Readonly<Record<string, string>>;
}

function claWorkflow(...path: string[]): { readonly jobs: Record<string, { steps: Step[] }> } {
  return loadYaml(readFileSync(join(REPO_ROOT, ...path), "utf8")) as ReturnType<typeof claWorkflow>;
}

const live = claWorkflow(".github", "workflows", "cla.yml");

function inputsOf(action: string): Readonly<Record<string, string>> {
  const step = live.jobs["cla"]?.steps.find((s) => s.uses?.startsWith(`${action}@`));
  if (step?.with === undefined) throw new Error(`cla.yml has no step that uses ${action}`);
  return step.with;
}

describe("cla.yml", () => {
  test("gives the action a token for the signatures file and nothing else", () => {
    const mint = inputsOf("actions/create-github-app-token");
    expect(mint["repositories"]).toBe(".github");
    const granted = Object.entries(mint).filter(([key]) => key.startsWith("permission-"));
    expect(granted).toEqual([["permission-contents", "write"]]);
  });

  test("exempts our bots, but nobody whose login merely contains `bot`", () => {
    const allowlist = inputsOf("contributor-assistant/github-action")["allowlist"] ?? "";
    // The action's own rule (`checkAllowList.ts`): equal, or for an entry with a star a match ANYWHERE in the login.
    const exempt = (login: string): boolean =>
      allowlist.split(",").some((entry) => {
        if (!entry.includes("*")) return entry === login;
        const parts = entry.split("*").map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
        return new RegExp(parts.join(".*")).test(login);
      });
    const ours = ["nimbus-release-bot[bot]", "dependabot[bot]", "github-actions[bot]", "claude"];
    expect(ours.filter((login) => !exempt(login))).toEqual([]);
    expect(["talbot", "robot", "bot", "botanist", "claudette", "someone"].filter(exempt)).toEqual(
      [],
    );
  });

  test("is what a new repository copies: the template in docs/cla does the same", () => {
    expect(claWorkflow("docs", "cla", "cla.yml")).toEqual(live);
  });
});
