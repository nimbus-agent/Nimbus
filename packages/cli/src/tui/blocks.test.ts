import { describe, expect, test } from "bun:test";

import {
  type Block,
  fenceAfter,
  fenceOpening,
  takeCompleteBlocks,
  withoutLastNewlines,
} from "./blocks.ts";

const ANSWER = "Intro\nstill intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nafter\n\ntail";

describe("takeCompleteBlocks", () => {
  test("cuts after a blank line outside a fence, and after a closed fence", () => {
    const taken = takeCompleteBlocks(ANSWER, null);
    expect(taken.blocks.map((b) => b.text)).toEqual([
      "Intro\nstill intro\n",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
      "after\n",
    ]);
    expect(taken.rest).toBe("tail");
    expect(taken.openFence).toBeNull();
  });

  test("a chunk cut at every position gives the same result", () => {
    const whole = takeCompleteBlocks(ANSWER, null);
    for (let i = 0; i <= ANSWER.length; i++) {
      const first = takeCompleteBlocks(ANSWER.slice(0, i), null);
      const second = takeCompleteBlocks(first.rest + ANSWER.slice(i), first.openFence);
      const blocks: Block[] = [...first.blocks, ...second.blocks];
      expect(blocks).toEqual(whole.blocks);
      expect(second.rest).toBe(whole.rest);
    }
  });

  test("goes on inside a fence that was open, and knows its marker", () => {
    const taken = takeCompleteBlocks("x\n\n```\ny\n~~~~\nz", "~~~");
    expect(taken.blocks).toEqual([{ text: "x\n\n```\ny\n~~~~", openFence: "~~~" }]);
    expect(taken.rest).toBe("z");
  });

  test("a fence line without its line break is not a closed fence yet", () => {
    expect(takeCompleteBlocks("code\n```", "```")).toEqual({
      blocks: [],
      rest: "code\n```",
      openFence: "```",
    });
  });
});

describe("fenceAfter", () => {
  test("says what is still open at the end of a text", () => {
    expect(fenceAfter("a\n```py\nco", null)).toBe("```");
    expect(fenceAfter("de\n```\nmore", "```")).toBeNull();
    expect(fenceAfter("``` not`a fence", null)).toBeNull();
    expect(fenceAfter("```", "````")).toBe("````");
  });
});

describe("fenceOpening", () => {
  test.each<[string, string | null]>([
    ["```ts", "```"],
    ["   `````", "`````"],
    ["~~~ a ` b", "~~~"],
    ["``` code ``` in a line", null],
    ["    ```", null],
    ["``", null],
    ["text ```", null],
  ])("%j", (line, marker) => {
    expect(fenceOpening(line)).toBe(marker);
  });
});

test("withoutLastNewlines cuts line breaks at the end only", () => {
  expect(withoutLastNewlines("\na\n\nb \n\n")).toBe("\na\n\nb ");
  expect(withoutLastNewlines("\n\n")).toBe("");
  expect(withoutLastNewlines("")).toBe("");
});
