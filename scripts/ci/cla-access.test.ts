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
  readonly if?: string;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, string>>;
}

function claWorkflow(...path: string[]): { readonly jobs: Record<string, { steps: Step[] }> } {
  return loadYaml(readFileSync(join(REPO_ROOT, ...path), "utf8")) as ReturnType<typeof claWorkflow>;
}

const live = claWorkflow(".github", "workflows", "cla.yml");

/** Our own step after the action: every commit and the opener need a signature. */
const AUTHORS = "nimbus-agent/.github/actions/cla-authors";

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

  test("then checks who wrote the commits, by the same signatures and the same exceptions", () => {
    const steps = live.jobs["cla"]?.steps ?? [];
    const uses = steps.map((step) => step.uses?.split("@")[0]);
    expect(uses.slice(-2)).toEqual(["contributor-assistant/github-action", AUTHORS]);
    // Without a pull request in the event there is nothing to check: a comment re-runs the job for it.
    expect(steps.at(-1)?.if).toBe("github.event_name == 'pull_request_target'");

    const signing = inputsOf("contributor-assistant/github-action");
    const checking = inputsOf(AUTHORS);
    expect(checking["signatures"]).toBe(signing["path-to-signatures"] ?? "");
    const people = (signing["allowlist"] ?? "").split(",").filter((entry) => !entry.includes("*"));
    expect(checking["exceptions"]?.split(",")).toEqual(people);
  });

  test("is what a new repository copies: the template in docs/cla does the same", () => {
    expect(claWorkflow("docs", "cla", "cla.yml")).toEqual(live);
  });
});
