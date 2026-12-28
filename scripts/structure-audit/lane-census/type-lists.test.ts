import { describe, expect, test } from "bun:test";
import { collectLaneCensus } from "../check-index-lane-coverage.ts";
import { extractTypeListReads } from "./type-lists.ts";

const STORED = new Set(["pr", "issue", "git_commit", "page", "doc", "model"]);

function typesReadIn(contents: string): readonly string[] {
  return extractTypeListReads("packages/gateway/src/agents/x.ts", contents, STORED).map(
    (read) => read.value,
  );
}

describe("extractTypeListReads", () => {
  test.each([
    ['const X_TYPES = ["pr", "commit"] as const;', ["pr", "commit"]],
    ['export const TYPES: readonly string[] = ["pr", "commit"];', ["pr", "commit"]],
    ['const X_TYPES = new Set(["pr", "commit"]);', ["pr", "commit"]],
    ['const X_TYPES: ReadonlySet<string> = new Set<string>(["pr", "commit"]);', ["pr", "commit"]],
    ['const X_TYPES = Object.freeze(["pr", "commit"]);', ["pr", "commit"]],
    ['const X_TYPES = [\n  "pr", // a pull request\n  "commit",\n];', ["pr", "commit"]],
    ['ask({ types: ["pr", "commit"] });', ["pr", "commit"]],
    ['const X_TYPES = ["pr", ...OTHER_TYPES];', ["pr"]],
    // Half of the words are enough: this was `nimbus negotiate`.
    ['const DOC_TYPES = ["page", "document"] as const;', ["page", "document"]],
  ])("%s", (contents, types) => {
    expect(typesReadIn(contents)).toEqual(types);
  });

  test.each([
    // A list of something else may share a word with the item types.
    'const SOURCE_TYPES = ["model", "session", "sync"];',
    'const X_TYPES = ["commit"];',
    'const NAMES = ["pr", "issue"];',
    '// const X_TYPES = ["pr", "commit"];',
    "const X_TYPES = [];",
  ])("not a list of item types: %s", (contents) => {
    expect(typesReadIn(contents)).toEqual([]);
  });

  test("a read says where its list begins", () => {
    const contents = '/* two\n   lines */\nconst X_TYPES = [\n  "pr",\n  "commit",\n];';
    const file = "packages/gateway/src/agents/x.ts";
    expect(extractTypeListReads(file, contents, STORED)).toEqual([
      { table: "item", kind: "type", value: "pr", file, line: 3 },
      { table: "item", kind: "type", value: "commit", file, line: 3 },
    ]);
  });
});

describe("collectLaneCensus, for a list of item types", () => {
  const writer = {
    relPath: "packages/gateway/src/connectors/x-sync.ts",
    contents:
      'ctx.upsertItem({ service: "github", type: "pr", metadata: {} });' +
      'ctx.upsertItem({ service: "filesystem", type: "git_commit", metadata: {} });',
  };
  const list = 'const X_TYPES = ["pr", "commit"] as const;';

  test("a type nobody stores is an unmatched read, and a stored one is not", () => {
    const relPath = "packages/gateway/src/agents/conflicts.ts";
    const census = collectLaneCensus([{ relPath, contents: list }, writer]);
    expect(census.reads.map((read) => read.value)).toEqual(["pr", "commit"]);
    expect(census.unmatchedItemReads).toEqual([
      {
        table: "item",
        kind: "type",
        value: "commit",
        file: relPath,
        line: 1,
        matchState: "unmatched",
      },
    ]);
  });

  test.each([
    // A connector's list names its vendor's own types.
    "packages/gateway/src/connectors/vendor-mapping.ts",
    "packages/gateway/src/agents/testing/x.test-helpers.ts",
  ])("%s is not read", (relPath) => {
    const census = collectLaneCensus([{ relPath, contents: list }, writer]);
    expect(census.unmatchedItemReads).toEqual([]);
  });
});
