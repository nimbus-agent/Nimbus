import { describe, expect, test } from "bun:test";
import { type BotPrInput, parseBotPr } from "./github-bot-pr-parse.ts";
import { findDockerTagTo, parseRenovate } from "./github-bot-pr-renovate.ts";
import {
  RENOVATE_BADGES_NPM,
  RENOVATE_ORDER_A,
  renovateTable,
} from "./testing/github-bot-pr-fixtures.ts";

function dep(over: Partial<BotPrInput> & { title: string }) {
  return parseBotPr({ bot: "dependabot", body: "", labels: [], ...over });
}
function ren(over: Partial<BotPrInput> & { title: string }) {
  return parseBotPr({ bot: "renovate", body: "", labels: [], ...over });
}

describe("parseBotPr: requirement, module and docker-tag titles", () => {
  const REQ_BODY =
    "Updates the requirements on [rack](https://github.com/rack/rack) to permit the latest version.\n<details>\n<summary>Changelog</summary>\n</details>";

  test("Dependabot requirement update: link from the body, dir from the title", () => {
    const r = dep({
      title: "Update rack requirement from ~> 3.0 to ~> 3.1 in /app",
      body: REQ_BODY,
      headRef: "dependabot/bundler/app/rack-3.1",
    });
    expect(r.bumps).toEqual([
      {
        bot: "dependabot",
        ecosystem: "bundler",
        package: "rack",
        from: "~> 3.0",
        to: "~> 3.1",
        manifest_path: "/app",
        source_repo_url: "https://github.com/rack/rack",
      },
    ]);
  });

  test("Dependabot requirement update with simple versions, prefix and case", () => {
    const r = dep({
      title: "build(deps): UPDATE sinatra requirement from >= 2.0 to >= 3.0",
      body: "Updates the requirements on [sinatra](https://github.com/sinatra/sinatra) to permit the latest version.",
    });
    expect(r.bumps).toHaveLength(1);
    expect(r.bumps[0]).toMatchObject({
      package: "sinatra",
      source_repo_url: "https://github.com/sinatra/sinatra",
    });
    const plain = dep({ title: "Update requests requirement from 2.31 to 2.32" });
    expect(plain.bumps[0]).toMatchObject({
      package: "requests",
      from: "2.31",
      to: "2.32",
      source_repo_url: null,
    });
  });

  test("a requirement link for a different package is not used", () => {
    const r = dep({ title: "Update other requirement from 1 to 2", body: REQ_BODY });
    expect(r.bumps[0]?.source_repo_url).toBeNull();
  });

  test("Renovate update module: gomod", () => {
    expect(
      ren({ title: "fix(deps): update module github.com/spf13/cobra to v1.9.0" }).bumps,
    ).toEqual([
      {
        bot: "renovate",
        ecosystem: "gomod",
        package: "github.com/spf13/cobra",
        from: null,
        to: "v1.9.0",
        manifest_path: null,
        source_repo_url: null,
      },
    ]);
  });

  test("Renovate docker tag and docker image: docker", () => {
    const tag = ren({ title: "chore(deps): Update golang Docker tag to v1.27.5" });
    expect(tag.bumps[0]).toMatchObject({
      package: "golang",
      to: "v1.27.5",
      ecosystem: "docker",
      from: null,
    });
    const image = ren({ title: "Update docker image postgres to v16.4" });
    expect(image.bumps[0]).toMatchObject({ package: "postgres", to: "v16.4", ecosystem: "docker" });
    expect(ren({ title: "chore: update ghcr.io/o/app docker tag to 1.2" }).bumps[0]).toMatchObject({
      package: "ghcr.io/o/app",
      to: "1.2",
    });
  });

  test("a table's badge still wins over a title fallback (table parsed first)", () => {
    const r = ren({ title: "Update module x to v2", body: RENOVATE_BADGES_NPM });
    expect(r.bumps[0]?.package).toBe("@fontsource/quicksand");
  });

  test("an escaped pipe in a Package cell does not split the row; an unescaped one fails", () => {
    const esc = renovateTable("| Package | Change |", "|---|---|", ["| a\\|b | `1` → `2` |"]);
    expect(
      ren({ title: "Update dependencies", body: esc }).bumps.map((b) => [b.package, b.from, b.to]),
    ).toEqual([["a|b", "1", "2"]]);
    const raw = renovateTable("| Package | Change |", "|---|---|", ["| a|b | `1` → `2` |"]);
    expect(ren({ title: "Update dependencies", body: raw }).bumps).toEqual([]);
  });

  test("the v in a Renovate title `to` is kept as written", () => {
    expect(ren({ title: "update dependency vite to v8.4.3" }).bumps[0]?.to).toBe("v8.4.3");
    expect(ren({ title: "update dependency vite to 8.4.3" }).bumps[0]?.to).toBe("8.4.3");
  });

  test("a Renovate title target keeps a whole range and drops only the known suffixes", () => {
    const to = (title: string) => ren({ title }).bumps[0]?.to;
    expect(to("Update dependency foo to ^1.2.0 || ^2.0.0")).toBe("^1.2.0 || ^2.0.0");
    expect(to("fix(deps): update dependency foo to >=1.2.0 <3 [SECURITY]")).toBe(">=1.2.0 <3");
    expect(to("Update dependency foo to v2 [security] - autoclosed")).toBe("v2");
    expect(to("Update dependency foo to v2 - abandoned")).toBe("v2");
    expect(to("update ghcr.io/o/app docker tag to 1.2 [SECURITY]")).toBe("1.2");
    // Still capped by cleanText (128 characters for a version).
    expect(to(`Update dependency foo to ${"1 ".repeat(200)}`)?.length).toBeLessThanOrEqual(128);
    // Over the cap, the head is kept and ends in an ellipsis: a cut version must not read as a whole one.
    const long = to(`Update dependency foo to ${"0".repeat(125)}1.0junk`);
    expect(long?.length).toBe(128);
    expect(long?.endsWith("…")).toBe(true);
    expect(to(`Update dependency foo to ${"0".repeat(125)}1.0`)).toBe(`${"0".repeat(125)}1.0`);
  });

  test("a Renovate uses-with row keeps ecosystem null", () => {
    const r = ren({ title: "Update dependencies", body: RENOVATE_ORDER_A });
    expect(r.bumps.filter((b) => b.package === "go").map((b) => b.ecosystem)).toEqual([
      "github-actions",
      null,
    ]);
  });
});

describe("review round 2: multi-package Bumps lines and backticked versions", () => {
  const UPDATES = "\nUpdates `a` from 1 to 2\nUpdates `b` from 3 to 4";

  test("two packages with links: Updates lines read, links matched", () => {
    const body = `Bumps [a](https://github.com/o/a) and [b](https://github.com/o/b).${UPDATES}`;
    const r = dep({ title: "Bump a and b", body });
    expect(r.bumps.map((b) => [b.package, b.from, b.to, b.source_repo_url])).toEqual([
      ["a", "1", "2", "https://github.com/o/a"],
      ["b", "3", "4", "https://github.com/o/b"],
    ]);
  });

  test("two packages without links, and three packages", () => {
    const two = dep({ title: "Bump a and b", body: `Bumps \`a\` and \`b\`.${UPDATES}` });
    expect(two.bumps.map((b) => b.package)).toEqual(["a", "b"]);
    const three = dep({
      title: "x",
      body: `Bumps [a](u), [b](u) and [c](u).${UPDATES}\nUpdates \`c\` from 5 to 6`,
    });
    expect(three.bumps.map((b) => b.package)).toEqual(["a", "b", "c"]);
  });

  test("a single-package PR is still not hijacked by a release-note line", () => {
    const body = "Bumps `x` from 1 to 2.\n<p>Bumps a and b\nUpdates `evil` from 0 to 9</p>";
    expect(dep({ title: "x", body }).bumps.map((b) => b.package)).toEqual(["x"]);
  });

  test("a plain-text 'Bumps the … group' in the release notes does not open the grouped reading", () => {
    const body =
      "Bumps `x` from 1 to 2.\n<details>\nBumps the deps group with 1 update: y\nUpdates `y` from 1 to 2\n</details>";
    expect(dep({ title: "x", body }).bumps.map((b) => [b.package, b.to])).toEqual([["x", "2"]]);
    const grouped =
      "Bumps the deps group with 2 updates: a and b.\nUpdates `a` from 1 to 2\nUpdates `b` from 3 to 4";
    expect(dep({ title: "x", body: grouped }).bumps.map((b) => b.package)).toEqual(["a", "b"]);
  });

  test("a backticked version is its whole content; an unbackticked one stops at markup", () => {
    const r = dep({ title: "x", body: "Bumps a from `>= 2, < 3` to `~> 3.1`." });
    expect(r.bumps[0]).toMatchObject({ from: ">= 2, < 3", to: "~> 3.1" });
    const u = dep({ title: "x", body: "Bumps a from 1.0 to 2.0</p>." });
    expect(u.bumps[0]).toMatchObject({ from: "1.0", to: "2.0" });
  });

  test("an unclosed backtick is read as an unbackticked version, so markup never lands in it", () => {
    const r = dep({ title: "x", body: "Bumps a from 1.0 to `2.0</p> and more" });
    expect(r.bumps[0]).toMatchObject({ from: "1.0", to: "2.0" });
  });
});

describe("findDockerTagTo: the linear replacement for /\\s+docker tag to\\s/i", () => {
  const OLD = /\s+docker tag to\s/i;
  test("matches where the old regex matched, on every shape", () => {
    for (const rest of [
      "ghcr.io/o/app docker tag to 1.2",
      "app   \t DOCKER Tag To\t1.2",
      "app docker tag to",
      "docker tag to 1.2",
      "app docker tag tox 1.2 docker tag to 2",
      "a dockerx tag to 1 b  docker tag to\n3",
      "",
      " ",
    ]) {
      const m = OLD.exec(rest);
      const want = m === null ? null : { start: m.index, end: m.index + m[0].length };
      expect(findDockerTagTo(rest)).toEqual(want);
    }
  });

  test("a long whitespace run without a match ends in linear time", () => {
    const rest = `x${" ".repeat(200_000)}docker tag t`;
    const t0 = performance.now();
    expect(findDockerTagTo(rest)).toBeNull();
    expect(parseRenovate(`update ${rest}`, "")).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});
