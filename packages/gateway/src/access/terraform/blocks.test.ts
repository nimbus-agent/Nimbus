import { describe, expect, test } from "bun:test";
import { type Block, terraformBlocks } from "./blocks.ts";
import { DraftRefusal } from "./refusal.ts";

const shape = (blocks: readonly Block[]): unknown[] =>
  blocks.map((b) => [b.type, b.labels, [...b.attributes.keys()], shape(b.blocks)]);

const nested = (depth: number): string => `${"a {\n".repeat(depth)}${"}\n".repeat(depth)}`;

describe("terraformBlocks", () => {
  test("gives each block its labels, attributes and nested blocks, in file order", () => {
    const text = [
      'resource "aws_iam_policy" name {',
      "  name = [",
      '    "a",',
      "  ]",
      '  statement { effect = "Allow" }',
      "  count = 1",
      "}",
      "locals {}",
    ].join("\n");
    const blocks = terraformBlocks(text);
    expect(shape(blocks)).toEqual([
      [
        "resource",
        ["aws_iam_policy", "name"],
        ["name", "count"],
        [["statement", [], ["effect"], []]],
      ],
      ["locals", [], [], []],
    ]);
    const attribute = blocks[0]?.attributes.get("name");
    expect(text.slice(attribute?.start, attribute?.end)).toBe('[\n    "a",\n  ]');
  });

  test.each([
    ["an attribute outside a block", "a = 1"],
    ["the same attribute twice", "b {\n a = 1\n a = 2\n}"],
    ["an attribute with no value", "b {\n a =\n}"],
    ["a block that is not closed", "b {\n a = 1\n"],
    ["a brace too many", "b {}\n}"],
    ["two things on one line", "b {} c {}"],
    ["a label that is no word or string", "b = {\n}\nc 1 = {}"],
    ["a nested block that is not closed", "b {\n c {\n}"],
  ])("refuses %s", (_what, text) => {
    expect(() => terraformBlocks(text)).toThrow(DraftRefusal);
  });

  test("reads 50 blocks inside each other and refuses 51", () => {
    expect(terraformBlocks(nested(50))).toHaveLength(1);
    expect(() => terraformBlocks(nested(51))).toThrow(DraftRefusal);
  });
});
