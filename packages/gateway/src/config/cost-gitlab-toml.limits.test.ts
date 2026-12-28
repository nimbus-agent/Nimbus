import { describe, expect, test } from "bun:test";
import {
  COST_GITLAB_MAX_GROUPS,
  COST_GITLAB_MAX_RUNNER_RATES,
  CostGitlabConfigError,
  readCostGitlabTable,
} from "./cost-gitlab-toml.ts";

/** The refusal `readCostGitlabTable` throws for this table. */
function refusal(table: Record<string, unknown>): string {
  try {
    readCostGitlabTable(table);
  } catch (e) {
    if (e instanceof CostGitlabConfigError) return e.message;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("[cost.gitlab] shapes and limits", () => {
  test("groups must be a list, of at most the limit", () => {
    expect(refusal({ groups: "acme" })).toBe("[cost.gitlab].groups must be a list of group paths");
    const many = Array.from({ length: COST_GITLAB_MAX_GROUPS + 1 }, (_, i) => `g${String(i)}`);
    expect(refusal({ groups: many })).toBe(
      `[cost.gitlab].groups: at most ${String(COST_GITLAB_MAX_GROUPS)}`,
    );
  });

  test("runner_rates must be a table, of at most the limit", () => {
    for (const bad of [null, 3, "fast", ["fast"]]) {
      expect(refusal({ runner_rates: bad })).toContain("runner_rates must be a table");
    }
    const many = Object.fromEntries(
      Array.from({ length: COST_GITLAB_MAX_RUNNER_RATES + 1 }, (_, i) => [`r${String(i)}`, 0.01]),
    );
    expect(refusal({ runner_rates: many })).toBe(
      `[cost.gitlab].runner_rates: at most ${String(COST_GITLAB_MAX_RUNNER_RATES)} runners`,
    );
  });

  test("a runner description is 1 to 255 characters with no control character", () => {
    for (const bad of ["", "x".repeat(256), "two\nlines"]) {
      expect(refusal({ runner_rates: { [bad]: 0.01 } })).toContain("is not a runner description");
    }
  });
});
