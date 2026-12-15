import { describe, expect, test } from "bun:test";
import { type BotName, type BotPrInput, parseBotPr } from "./github-bot-pr-parse.ts";
import { sourceRepoUrl } from "./github-bot-pr-shared.ts";
import {
  DEPENDABOT_GROUP_BODY,
  DEPENDABOT_SHA_BODY,
  DEPENDABOT_SINGLE_BODY,
  RENOVATE_BADGES_NPM,
  RENOVATE_NO_BADGES,
  RENOVATE_ORDER_A,
  RENOVATE_ORDER_B,
  renovateTable,
} from "./testing/github-bot-pr-fixtures.ts";

function dep(over: Partial<BotPrInput> & { title: string }) {
  return parseBotPr({ bot: "dependabot", body: "", labels: [], ...over });
}
function ren(over: Partial<BotPrInput> & { title: string }) {
  return parseBotPr({ bot: "renovate", body: "", labels: [], ...over });
}

describe("parseBotPr: Dependabot", () => {
  test("single package from the body line, with the package link", () => {
    const r = dep({
      title:
        "chore(deps): bump stefanzweifel/git-auto-commit-action from 7.2.1 to 7.3.0 in the actions-deps group",
      body: DEPENDABOT_SINGLE_BODY,
      headRef: "dependabot/github_actions/actions-deps-abc",
    });
    expect(r.kind).toBe("dependency");
    expect(r.bumps).toEqual([
      {
        bot: "dependabot",
        ecosystem: "github-actions",
        package: "stefanzweifel/git-auto-commit-action",
        from: "7.2.1",
        to: "7.3.0",
        manifest_path: null,
        source_repo_url: "https://github.com/stefanzweifel/git-auto-commit-action",
      },
    ]);
  });

  test("commit SHA versions with backticks", () => {
    const r = dep({ title: "Bump disko from `b4b178f` to `e1bafa5`", body: DEPENDABOT_SHA_BODY });
    expect(r.bumps).toHaveLength(1);
    expect(r.bumps[0]).toMatchObject({ package: "disko", from: "b4b178f", to: "e1bafa5" });
    expect(r.bumps[0]?.source_repo_url).toBe("https://github.com/nix-community/disko");
  });

  test.each([
    [
      "chore(deps): bump ruff from 0.17.6 to 0.17.7 in the dev-dependencies group",
      "ruff",
      "0.17.6",
      "0.17.7",
      null,
    ],
    [
      "⬆️ Bump @morinoparty/hagaki from 0.4.1 to 0.5.0 in the npm-minor-patch group",
      "@morinoparty/hagaki",
      "0.4.1",
      "0.5.0",
      null,
    ],
    ["BUMP lodash from 1 to 2", "lodash", "1", "2", null],
    ["build(deps-dev): Bump vite from 5.0.0 to 5.1.0 in /web", "vite", "5.0.0", "5.1.0", "/web"],
    ["chore(deps): bump actions/checkout from 4 to 7", "actions/checkout", "4", "7", null],
  ])("title fallback: %s", (title, pkg, from, to, dir) => {
    const r = dep({ title });
    expect(r.bumps).toHaveLength(1);
    expect(r.bumps[0]).toMatchObject({
      package: pkg,
      from,
      to,
      manifest_path: dir,
      source_repo_url: null,
      ecosystem: null,
    });
  });

  test("grouped title without a body yields no bumps", () => {
    expect(dep({ title: "build(deps-dev): bump the eslint group with 3 updates" }).bumps).toEqual(
      [],
    );
  });

  test("grouped body: one bump per package, links matched from the summary", () => {
    const r = dep({
      title: "Bump the eslint group in /web with 3 updates",
      body: DEPENDABOT_GROUP_BODY,
      headRef: "dependabot/npm_and_yarn/web/eslint-abc",
    });
    expect(r.bumps.map((b) => [b.package, b.from, b.to])).toEqual([
      ["eslint", "9.1.0", "9.2.0"],
      ["@eslint/js", "9.1.0", "9.2.0"],
      ["eslint-plugin-x", "1.0.0", "2.0.0"],
    ]);
    expect(r.bumps.map((b) => b.source_repo_url)).toEqual([
      "https://github.com/eslint/eslint",
      "https://github.com/eslint/eslint",
      "https://github.com/o/eslint-plugin-x",
    ]);
    expect(r.bumps.every((b) => b.ecosystem === "npm" && b.manifest_path === "/web")).toBe(true);
  });

  test("body lines without backticks, without a link, with a backticked bare name", () => {
    expect(
      dep({ title: "x", body: "Bumps [a](https://github.com/o/a) from 1.0 to 2.0." }).bumps[0],
    ).toMatchObject({ package: "a", from: "1.0", to: "2.0" });
    expect(dep({ title: "x", body: "Bumps a from 1.0 to 2.0." }).bumps[0]).toMatchObject({
      package: "a",
      source_repo_url: null,
      to: "2.0",
    });
    expect(dep({ title: "x", body: "Bumps `a` from `1.0` to `2.0`." }).bumps[0]).toMatchObject({
      package: "a",
      from: "1.0",
      to: "2.0",
    });
  });

  test("ecosystem: head ref wins, then label, else null", () => {
    expect(
      dep({ title: "bump a from 1 to 2", headRef: "dependabot/go_modules/x-1" }).bumps[0]
        ?.ecosystem,
    ).toBe("gomod");
    expect(
      dep({ title: "bump a from 1 to 2", headRef: "dependabot/weird/x", labels: ["python"] })
        .bumps[0]?.ecosystem,
    ).toBe("pip");
    expect(
      dep({ title: "bump a from 1 to 2", labels: ["dependencies", "javascript"] }).bumps[0]
        ?.ecosystem,
    ).toBe("npm");
    expect(
      dep({ title: "bump a from 1 to 2", labels: ["dependencies"] }).bumps[0]?.ecosystem,
    ).toBeNull();
    expect(
      dep({ title: "bump a from 1 to 2", headRef: "feature/x" }).bumps[0]?.ecosystem,
    ).toBeNull();
  });

  test("every Dependabot ecosystem name normalizes; an unmapped one is null", () => {
    const names: [string, string][] = [
      ["npm_and_yarn", "npm"],
      ["pip", "pip"],
      ["go_modules", "gomod"],
      ["github_actions", "github-actions"],
      ["bundler", "bundler"],
      ["cargo", "cargo"],
      ["maven", "maven"],
      ["gradle", "gradle"],
      ["nuget", "nuget"],
      ["composer", "composer"],
      ["docker", "docker"],
    ];
    for (const [raw, want] of names) {
      expect(
        dep({ title: "bump a from 1 to 2", headRef: `dependabot/${raw}/x` }).bumps[0]?.ecosystem,
      ).toBe(want);
    }
    expect(
      dep({ title: "bump a from 1 to 2", headRef: "dependabot/terraform/x" }).bumps[0]?.ecosystem,
    ).toBeNull();
  });

  test("unparseable text yields no bumps", () => {
    expect(dep({ title: "Update README", body: "hello" })).toEqual({
      bumps: [],
      kind: "dependency",
    });
    expect(dep({ title: "x", body: null })).toEqual({ bumps: [], kind: "dependency" });
  });
});

describe("parseBotPr: Renovate", () => {
  test.each([
    ["build(deps): update dependency vite to v8.4.3", "vite", "v8.4.3"],
    [
      "Update dependency Soenneker.Utils.AutoBogus to 11.0.1054",
      "Soenneker.Utils.AutoBogus",
      "11.0.1054",
    ],
    ["fix(deps): update dependency next to ^16.2.12 [security]", "next", "^16.2.12"],
    ["chore(deps): update dependency aqua:jdx/hk to v2.17.0", "aqua:jdx/hk", "v2.17.0"],
    ["deps: Update dependency node to v26.14.0", "node", "v26.14.0"],
    ["chore: update dependency eslint to ~9.1.0", "eslint", "~9.1.0"],
    ["chore: update dependency a to >=2.0.0", "a", ">=2.0.0"],
  ])("title fallback: %s", (title, pkg, to) => {
    const r = ren({ title });
    expect(r.bumps).toEqual([
      {
        bot: "renovate",
        ecosystem: null,
        package: pkg,
        from: null,
        to,
        manifest_path: null,
        source_repo_url: null,
      },
    ]);
  });

  test("table, Package/Change first with badges: ecosystems from datasource and type", () => {
    const r = ren({ title: "Update dependencies", body: RENOVATE_ORDER_A });
    expect(r.bumps.map((b) => [b.package, b.from, b.to, b.ecosystem])).toEqual([
      ["github.com/coder/websocket", "v1.8.15", "v1.8.16", "gomod"],
      ["go", "1.27.4", "1.27.5", "github-actions"],
      ["go", "1.27.4", "1.27.6", null], // uses-with is not "action": strict reading of U7
      ["golang", "1.27.4-alpine", "1.27.5-alpine", "docker"],
      ["golang.org/x/sys", "v0.50.0", "v0.51.0", null], // unmapped datasource
    ]);
    expect(r.bumps[0]?.source_repo_url).toBe("https://github.com/coder/websocket");
    expect(r.bumps[3]?.source_repo_url).toBe("https://github.com/docker-library/golang");
    expect(r.bumps[4]?.source_repo_url).toBeNull(); // pkg.go.dev
  });

  test("table, Change last, no badges: the (source) link wins and duplicates collapse", () => {
    const r = ren({ title: "Update dependencies", body: RENOVATE_ORDER_B });
    expect(r.bumps.map((b) => [b.package, b.from, b.to, b.ecosystem])).toEqual([
      ["cachix/install-nix-action", "v32.1.0", "v32.1.1", null],
      ["socket2", "0.6.5", "0.6.7", null],
      ["tokio", "1.54.1", "1.54.2", null],
    ]);
    expect(r.bumps[2]?.source_repo_url).toBe("https://github.com/tokio-rs/tokio");
  });

  test("Change cell inside a link, `->`, and an npm badge datasource", () => {
    const r = ren({ title: "Update dependencies", body: RENOVATE_BADGES_NPM });
    expect(r.bumps.map((b) => [b.package, b.from, b.to, b.ecosystem])).toEqual([
      ["@fontsource/quicksand", "5.3.0", "5.3.1", "npm"],
      ["jsdom", "31.1.0", "31.2.0", "npm"],
    ]);
    expect(r.bumps[0]?.source_repo_url).toBe("https://github.com/fontsource/font-files");
  });

  test("plain and backticked Package cells, no badges", () => {
    const r = ren({ title: "Update dependencies", body: RENOVATE_NO_BADGES });
    expect(r.bumps.map((b) => [b.package, b.from, b.to, b.ecosystem])).toEqual([
      ["lodash", "4.17.20", "4.17.21", null],
      ["left-pad", "^1.0.0", "^1.3.0", null],
    ]);
  });

  test("rows without a change (lock file maintenance) are skipped; table falls back to the title", () => {
    const body = renovateTable("| Package | Change |", "|---|---|", [
      "| Lock file maintenance | |",
    ]);
    expect(ren({ title: "Update dependencies", body }).bumps).toEqual([]);
    expect(ren({ title: "update dependency x to 2", body }).bumps[0]).toMatchObject({
      package: "x",
      from: null,
      to: "2",
    });
  });

  test.each([
    "Configure Renovate",
    "chore(deps): Lock file maintenance",
    "lock-file maintenance",
    "Lockfile maintenance",
  ])("maintenance title: %s", (title) => {
    expect(ren({ title, body: RENOVATE_ORDER_B })).toEqual({ bumps: [], kind: "maintenance" });
  });

  test("Dependabot is never maintenance", () => {
    expect(dep({ title: "Configure Renovate" }).kind).toBe("dependency");
  });

  test("a table without a marker or with a malformed separator parses nothing", () => {
    expect(
      ren({
        title: "Update dependencies",
        body: RENOVATE_NO_BADGES.replace("This PR contains the following updates", "Hello"),
      }).bumps,
    ).toEqual([]);
    expect(
      ren({
        title: "Update dependencies",
        body: renovateTable("| Package | Change |", "nonsense", ["| a | 1 → 2 |"]),
      }).bumps,
    ).toEqual([]);
    expect(
      ren({
        title: "Update dependencies",
        body: renovateTable("| Name | Version |", "|---|---|", ["| a | 1 → 2 |"]),
      }).bumps,
    ).toEqual([]);
  });

  test("Mend datasource names map through the shared table", () => {
    const row = (ds: string) =>
      `| [p](https://redirect.github.com/o/p) | \`1\` → \`2\` | ![age](https://developer.mend.io/api/mc/badges/age/${ds}/p/2) |`;
    const names: [string, string | null][] = [
      ["npm", "npm"],
      ["pypi", "pip"],
      ["go", "gomod"],
      ["crate", "cargo"],
      ["maven", "maven"],
      ["nuget", "nuget"],
      ["packagist", "composer"],
      ["rubygems", "bundler"],
      ["docker", "docker"],
      ["github-tags", null],
      ["something-else", null],
    ];
    for (const [ds, want] of names) {
      const body = renovateTable("| Package | Change | Age |", "|---|---|---|", [row(ds)]);
      expect(ren({ title: "Update dependencies", body }).bumps[0]?.ecosystem).toBe(want);
    }
  });
});

describe("source_repo_url", () => {
  test.each([
    ["https://github.com/o/r", "https://github.com/o/r"],
    ["https://redirect.github.com/o/r", "https://github.com/o/r"],
    ["https://github.com/o/r.git", "https://github.com/o/r"],
    ["https://github.com/o/r/tree/HEAD/packages/x", "https://github.com/o/r"],
    ["https://github.com/o/r?tab=x#frag", "https://github.com/o/r"],
    ["https://github.com/o/r/", "https://github.com/o/r"],
    ["https://GitHub.com/o/r", "https://github.com/o/r"],
  ])("accepts %s", (raw, want) => {
    expect(sourceRepoUrl(raw)).toBe(want);
  });

  test.each([
    "http://github.com/o/r",
    "https://ghe.example.com/o/r",
    "https://evil.com/o/r",
    "https://github.com.evil.com/o/r",
    "https://github.com./o/r",
    "javascript:alert(1)",
    "https://user@github.com/o/r",
    "https://user:pw@github.com/o/r",
    "https://github.com:8443/o/r",
    "https://github.com/o/..",
    "https://github.com/o/../x",
    "https://github.com/o",
    "https://github.com/",
    "https://github.com/o/r r",
    "not a url",
    "",
  ])("rejects %s", (raw) => {
    expect(sourceRepoUrl(raw)).toBeNull();
  });

  test("a hostile link in a body is stored as null", () => {
    const r = dep({ title: "x", body: "Bumps [a](https://evil.example/o/r) from 1 to 2." });
    expect(r.bumps[0]?.source_repo_url).toBeNull();
    const k = dep({ title: "x", body: "Bumps [a](javascript:alert(1)) from 1 to 2." });
    expect(k.bumps[0]?.source_repo_url).toBeNull();
  });
});

describe("caps and screening", () => {
  test("package capped at 214, versions at 128, manifest path at 256", () => {
    const r = dep({
      title: `bump ${"p".repeat(300)} from ${"1".repeat(200)} to ${"2".repeat(200)} in /${"d".repeat(400)}`,
    });
    const b = r.bumps[0];
    expect(b?.package).toHaveLength(214);
    expect(b?.from).toHaveLength(128);
    expect(b?.to).toHaveLength(128);
    expect(b?.manifest_path).toHaveLength(256);
  });

  test.each([
    ["control", "1\u0007.0"],
    ["format (zero width)", "1\u200b.0"],
    ["bidi override", "1\u202e.0"],
    ["line separator", "1\u2028.0"],
    ["paragraph separator", "1\u2029.0"],
  ])("a version with a %s character is dropped (from → null)", (_n, v) => {
    const r = dep({ title: "x", body: `Bumps a from ${v} to 2.0.` });
    expect(r.bumps[0]).toMatchObject({ package: "a", from: null, to: "2.0" });
  });

  test("an unsafe package or `to` removes the element", () => {
    expect(dep({ title: "x", body: "Bumps a\u202eb from 1 to 2." }).bumps).toEqual([]);
    expect(dep({ title: "x", body: "Bumps a from 1 to 2\u200b." }).bumps).toEqual([]);
  });

  test("150 table rows yield 100 bumps; duplicate rows collapse", () => {
    const rows = Array.from({ length: 150 }, (_, i) => `| pkg${i} | \`1\` → \`2\` |`);
    const body = renovateTable("| Package | Change |", "|---|---|", rows);
    expect(ren({ title: "Update dependencies", body }).bumps).toHaveLength(100);
    const dup = renovateTable(
      "| Package | Change |",
      "|---|---|",
      Array(5).fill("| same | `1` → `2` |"),
    );
    expect(ren({ title: "Update dependencies", body: dup }).bumps).toHaveLength(1);
  });

  test("a 1 MiB body is read only to its first 64 KiB", () => {
    const early = "Bumps the g group with 1 updates: [a](u)\nUpdates `a` from 1 to 2\n";
    const late = "Updates `late` from 1 to 2\n";
    const filler = "x".repeat(70_000);
    const body = `${early}${filler}\n${late}${"y".repeat(1_000_000)}`;
    const r = dep({ title: "x", body });
    expect(r.bumps.map((b) => b.package)).toEqual(["a"]);
  });

  test("adversarial 64 KiB bodies parse in bounded time", () => {
    const bodies = [
      `Bumps the g group with 1 updates: ${"[".repeat(65_000)}`,
      `Bumps the g group with 1 updates: ${"[a](".repeat(16_000)}`,
      `This PR contains the following updates:\n| Package | Change |\n|---|---|\n${"| [ ` ".repeat(10_000)}`,
      `This PR contains the following updates:\n| Package | Change |\n|---|---|\n${"|[a](|".repeat(10_000)}`,
      `Updates ${"`a` from ".repeat(8_000)}`,
      `Bumps ${"[".repeat(30_000)} from ${" to ".repeat(8_000)}`,
      `${"Updates `a` from 1 to 2\n".repeat(3_000)}`,
      `${"|a|→|".repeat(13_000)}`,
      "\n".repeat(65_000),
      " ".repeat(65_000),
    ];
    for (const bot of ["dependabot", "renovate"] as BotName[]) {
      const start = performance.now();
      for (const body of bodies) parseBotPr({ bot, title: "bump a from 1 to 2", body, labels: [] });
      expect(performance.now() - start).toBeLessThan(2000);
    }
  });
});

describe("review fixes: release-note lines, token ends, surrogates", () => {
  test("a single-package PR keeps its Bumps bump whatever its release notes say", () => {
    const body = "Bumps `x` from 1 to 2.\n<p>See:\nUpdates `evil` from 0 to 9</p>";
    const r = dep({ title: "bump x from 1 to 2", body });
    expect(r.bumps.map((b) => [b.package, b.from, b.to])).toEqual([["x", "1", "2"]]);
  });

  test("a grouped PR is still read from its Updates lines", () => {
    const body =
      "Bumps the g group with 2 updates: [a](https://github.com/o/a), [b](https://github.com/o/b).\n\nUpdates `a` from 1 to 2\nUpdates `b` from 3 to 4";
    expect(
      dep({ title: "Bump the g group with 2 updates", body }).bumps.map((b) => b.package),
    ).toEqual(["a", "b"]);
  });

  test("a version token never carries HTML or Markdown", () => {
    const body =
      "Updates `a` from 1</p> to 2</p>\nUpdates `b` from `3` to 4)\nUpdates `c` from 5 to 6]";
    const r = dep({ title: "x", body: `Bumps the g group with 3 updates: [a](u)\n${body}` });
    expect(r.bumps.map((b) => [b.package, b.from, b.to])).toEqual([
      ["a", "1", "2"],
      ["b", "3", "4"],
      ["c", "5", "6"],
    ]);
  });

  test("a cap that falls inside a surrogate pair drops the half pair", () => {
    const r = dep({ title: `bump ${"a".repeat(213)}\u{1F600} from 1 to 2` });
    const p = r.bumps[0]?.package ?? "";
    expect(p).toBe("a".repeat(213));
    expect(p.isWellFormed()).toBe(true);
  });

  test("a lone surrogate inside a value drops the value", () => {
    expect(dep({ title: "x", body: "Bumps a from 1\ud83d to 2." }).bumps[0]?.from).toBeNull();
    expect(dep({ title: "x", body: "Bumps a\ud83d from 1 to 2." }).bumps).toEqual([]);
    expect(dep({ title: "x", body: "Bumps a from 1 to 2\u{1F600}." }).bumps[0]?.to).toBe(
      "2\u{1F600}",
    );
  });

  test("a real Renovate row with an empty Type cell parses (golang-version datasource)", () => {
    const body = renovateTable(
      "| Package | Change | Age | Confidence | Type | Update |",
      "|---|---|---|---|---|---|",
      [
        "| [go](https://go.dev/) ([source](https://redirect.github.com/golang/go)) | `1.27.4` → `1.27.5` | ![age](https://developer.mend.io/api/mc/badges/age/golang-version/go/1.27.5?slim=true) | ![confidence](x) |  | patch |",
      ],
    );
    expect(ren({ title: "Update dependencies", body }).bumps).toEqual([
      {
        bot: "renovate",
        ecosystem: null,
        package: "go",
        from: "1.27.4",
        to: "1.27.5",
        manifest_path: null,
        source_repo_url: "https://github.com/golang/go",
      },
    ]);
  });
});
