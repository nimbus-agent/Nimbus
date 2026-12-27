import { describe, expect, test } from "bun:test";
import type { StoredCiRun } from "../../index/ci-run-store.ts";
import { isRemovable } from "./clean.ts";

const HUB = "https://github.com";
const keep = { branches: new Set(["mine"]), shas: new Set(["abc"]) };

const removable = (metadata: Record<string, unknown>): boolean => {
  const row: StoredCiRun = {
    id: "i",
    externalId: "big/project#run-1",
    url: `${HUB}/big/project/actions/runs/1`,
    metadata: JSON.stringify(metadata),
    modifiedAt: 1,
    syncedAt: 1,
  };
  return isRemovable(row, keep, 2, HUB);
};

describe("a stored run of a pull request", () => {
  const theirs = { event: "pull_request", headBranch: "theirs", headSha: "def" };

  test("goes when its branch and commit are nobody's here", () => {
    expect(removable(theirs)).toBe(true);
    expect(removable({ ...theirs, headBranch: "mine" })).toBe(false);
    expect(removable({ ...theirs, headSha: "abc" })).toBe(false);
  });

  test.each([undefined, null, ""])("stays when its commit is not known (%p)", (headSha) => {
    expect(removable({ ...theirs, headSha })).toBe(false);
  });
});
