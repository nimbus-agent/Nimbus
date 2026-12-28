import { describe, expect, test } from "bun:test";

import { listActiveRepos, outputLines, reposToAudit } from "./_org-repos.ts";

const answer = (ok: boolean, stdout = "") => ({ ok, stdout, stderr: "" });

describe("outputLines", () => {
  test("drops empty lines and the space around a name", () => {
    expect(outputLines("a\n\n b \r\nc\n")).toEqual(["a", "b", "c"]);
  });

  test("an empty answer holds no name", () => {
    expect(outputLines("\n")).toEqual([]);
  });
});

describe("listActiveRepos", () => {
  test("asks for every page and leaves archived repositories to GitHub's filter", () => {
    const asked: string[][] = [];
    const repos = listActiveRepos((args) => {
      asked.push(args);
      return answer(true, "Nimbus\nnimbus-sdk\n");
    });
    expect(repos).toEqual(["Nimbus", "nimbus-sdk"]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("--paginate");
    expect(asked[0]).toContain("orgs/nimbus-agent/repos");
    expect(asked[0]?.at(-1)).toContain(".archived == false");
  });

  test("no answer is `null`, not an empty organization", () => {
    expect(listActiveRepos(() => answer(false))).toBeNull();
  });
});

describe("reposToAudit", () => {
  const LEFT_OUT = { tap: "generated files only" };

  test("a repository nobody has named yet is read", () => {
    expect(reposToAudit(["Nimbus", "tap", "brand-new"], LEFT_OUT)).toEqual({
      repos: ["Nimbus", "brand-new"],
      errors: [],
    });
  });

  test("a left-out name without an active repository is an error", () => {
    const { repos, errors } = reposToAudit(["Nimbus"], LEFT_OUT);
    expect(repos).toEqual(["Nimbus"]);
    expect(errors).toEqual([
      "tap: left out by name, but there is no active repository of that name",
    ]);
  });

  test("a repository named like an object property is read", () => {
    expect(reposToAudit(["constructor"], {}).repos).toEqual(["constructor"]);
  });
});
