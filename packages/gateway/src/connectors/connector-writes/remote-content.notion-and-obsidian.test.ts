import { describe, expect, test } from "bun:test";
import { remoteContentIn } from "./remote-content.ts";
import {
  expectAllowed,
  expectRefused,
  FULLWIDTH_BANG,
  LF,
} from "./testing/remote-content.test-helpers.ts";

// ---------------------------------------------------------------------------------------------
// R8: Notion (Review Focus 5)
// ---------------------------------------------------------------------------------------------

/** A block nested three levels deep (toggle > bulleted item > `leaf`). */
function threeDeep(leaf: string): string {
  return `[{"toggle":{"rich_text":[],"children":[{"bulleted_list_item":{"rich_text":[],"children":[${leaf}]}}]}}]`;
}

/** Arrays nested `n` deep (container depth `n`). */
function nestedArrays(n: number): string {
  return `${"[".repeat(n)}${"]".repeat(n)}`;
}

describe("Notion block and property JSON (plan R8)", () => {
  const BLOCKS: readonly (readonly [string, string, string])[] = [
    [
      "an embed nested three levels deep",
      threeDeep(`{"type":"embed","embed":{"url":"https://h"}}`),
      threeDeep(`{"type":"paragraph","paragraph":{"rich_text":[]}}`),
    ],
    [
      "an external image three levels deep",
      threeDeep(`{"type":"image","image":{"type":"external","external":{"url":"https://h"}}}`),
      threeDeep(`{"type":"image","image":{"type":"file_upload","file_upload":{"id":"x"}}}`),
    ],
    [
      "a bookmark three levels deep",
      threeDeep(`{"type":"bookmark","bookmark":{"url":"https://h"}}`),
      threeDeep(`{"type":"quote","quote":{"rich_text":[]}}`),
    ],
    [
      "a video with its own url (rule c)",
      `[{"video":{"url":"https://h"}}]`,
      `[{"video":{"caption":[]}}]`,
    ],
    [
      "a custom emoji url (rule c)",
      `[{"custom_emoji":{"url":"https://h"}}]`,
      `[{"custom_emoji":{"id":"x"}}]`,
    ],
    [
      "an upper-case URL key under a media key",
      `[{"Image":{"URL":"https://h"}}]`,
      `[{"Image":{"name":"x"}}]`,
    ],
    [
      "a callout icon.external",
      `[{"callout":{"rich_text":[],"icon":{"external":{"url":"https://h"}}}}]`,
      `[{"callout":{"rich_text":[],"icon":{"emoji":"x"}}}]`,
    ],
    [
      "a link_preview mention",
      `[{"paragraph":{"rich_text":[{"type":"mention","mention":{"type":"link_preview","link_preview":{"url":"https://h"}}}]}}]`,
      `[{"paragraph":{"rich_text":[{"type":"mention","mention":{"type":"page","page":{"id":"x"}}}]}}]`,
    ],
    [
      "a link_mention key",
      `[{"link_mention":{"href":"https://h"}}]`,
      `[{"link":{"href":"https://h"}}]`,
    ],
    ["an upper-case key (Embed)", `[{"Embed":{"url":"https://h"}}]`, `[{"Divider":{}}]`],
    ["an upper-case type value (EMBED)", `[{"type":"EMBED"}]`, `[{"type":"DIVIDER"}]`],
    ["65 levels of nesting", nestedArrays(65), nestedArrays(64)],
    ["not JSON", "[{", "[{}]"],
    ["an object given as blocks", "{}", "[]"],
    ["null given as blocks", "null", "[]"],
    ["a string given as blocks", `"x"`, "[]"],
  ];

  test.each(BLOCKS)("blocks: %s", (_label, refused, allowed) => {
    expectRefused("notion-blocks", refused, true);
    expectAllowed("notion-blocks", allowed);
  });

  const PROPERTIES: readonly (readonly [string, string, string])[] = [
    [
      "an external file entry",
      `{"Files":{"files":[{"name":"x","type":"external","external":{"url":"https://h"}}]}}`,
      `{"Files":{"files":[{"name":"x","type":"file_upload","file_upload":{"id":"x"}}]}}`,
    ],
    ["a JSON __proto__ key is walked", `{"__proto__":{"external":{}}}`, `{"__proto__":{"x":{}}}`],
    ["an array given as properties", "[]", "{}"],
    ["null given as properties", "null", "{}"],
  ];

  test.each(PROPERTIES)("properties: %s", (_label, refused, allowed) => {
    expectRefused("notion-properties", refused, true);
    expectAllowed("notion-properties", allowed);
  });

  test.each([
    [
      "a text link",
      `[{"paragraph":{"rich_text":[{"type":"text","text":{"content":"x","link":{"url":"https://h"}}}]}}]`,
    ],
    ["an href", `[{"paragraph":{"rich_text":[{"href":"https://h","plain_text":"x"}]}}]`],
    [
      "a string value that names a refused key",
      `[{"paragraph":{"rich_text":[{"plain_text":"embed external"}]}}]`,
    ],
  ])("blocks allowed: %s", (_label, json) => {
    expectAllowed("notion-blocks", json);
  });

  test("a url property is allowed", () => {
    expectAllowed("notion-properties", `{"Site":{"url":"https://h"}}`);
  });

  test("the node cap: 100,000 values pass, 100,001 do not", () => {
    // The root array counts as one value.
    expectAllowed("notion-blocks", `[${Array.from({ length: 99_999 }, () => "0").join(",")}]`);
    expectRefused(
      "notion-blocks",
      `[${Array.from({ length: 100_001 }, () => "0").join(",")}]`,
      true,
    );
  });

  test("an input over REMOTE_SCAN_MAX_CHARS is refused", () => {
    expectRefused("notion-blocks", `[${" ".repeat(2_000_000)}]`, true);
  });
});

// ---------------------------------------------------------------------------------------------
// R9: Obsidian (Review Focus 5)
// ---------------------------------------------------------------------------------------------

describe("Obsidian Markdown (plan R9)", () => {
  const OBSIDIAN: readonly (readonly [string, string, string])[] = [
    ["an image with no alt", "![](https://h)", "[](https://h)"],
    ["a space before the URL", "![x]( https://h)", "[x]( https://h)"],
    ["an angle-bracket URL", "![x](<https://h>)", "[x](<https://h>)"],
    ["a reference image", `![x][r]${LF}[r]: https://h`, `[x][r]${LF}[r]: https://h`],
    ["a relative image", "![x](a.png)", "![[a.png]]"],
    ["a URL as an embed target", "![[https://h]]", "![[h]]"],
    ["a colon in an embed target", "![[a:b]]", "![[a-b]]"],
    ["an absolute embed target", "![[/x]]", "![[x]]"],
    ["a backslash embed target", "![[\\x]]", "![[x]]"],
    ["an unterminated embed", "![[x", "![[x]]"],
    ["an empty embed", "![[]]", "![[x]]"],
    ["an embed target holding another opener", "![[a![[b]]", "![[a]]![[b]]"],
    ["an embed target holding `[[`", "![[a [[b]]", "![[a]] [[b]]"],
    ["an embed followed by a destination", "![[x]](https://h)", "![[x]] (see https://h)"],
    ["an embed followed by a reference", "![[x]][r]", "![[x]] [r]"],
    ["an inline img", "<img src=//h>", "<i>x</i>"],
    ["an inline iframe", "<iframe src=//h></iframe>", "<div>x</div>"],
    ["an inline link element (no tripwire match)", "<link href=x>", "<a href=x>x</a>"],
    ["a fullwidth bang", `${FULLWIDTH_BANG}[](https://h)`, "[](https://h)"],
    ["an entity bang", "&#33;[x](y)", "&#33; [x](y)"],
    ["an escaped bang (stated)", "\\![x](https://h)", "\\[x](https://h)"],
    [
      "an image in a fenced block (stated)",
      `\`\`\`${LF}![x](y)${LF}\`\`\``,
      `\`\`\`${LF}[x](y)${LF}\`\`\``,
    ],
    ["an inline style", "<style>p{background:url(x)}</style>", "<style>p{color:red}</style>"],
    ["markup that does not tokenize", "if a <b", "if a < b"],
    ["a cid image (no cid: in Obsidian)", `<img src="cid:x">`, `<img src="x">`],
  ];

  test.each(OBSIDIAN)("%s", (_label, refused, allowed) => {
    expectRefused("obsidian-markdown", refused, true);
    expectAllowed("obsidian-markdown", allowed);
  });

  test.each([
    ["a note embed", "![[note]]"],
    ["a sized image embed", "![[img.png|200]]"],
    ["two embeds", "![[a]] and ![[b|x]]"],
    ["a heading embed", "![[note#Heading]]"],
    ["a link", "[link](https://h)"],
    ["an autolink", "<https://h>"],
    ["a reference definition (a link)", "[r]: https://h"],
    ["plain text", "Met with the team. Next: ship it."],
  ])("allowed: %s", (_label, text) => {
    expectAllowed("obsidian-markdown", text);
  });

  test("R6: literal url( text is refused (stated over-refusal); the tripwire is (c)", () => {
    expect(remoteContentIn("obsidian-markdown", "use url(x) here")).toBe(true);
    expect(remoteContentIn("obsidian-markdown", "use url(x) here", { tripwire: false })).toBe(
      false,
    );
  });

  test("a note that does not settle is refused", () => {
    expectRefused("obsidian-markdown", "&amp;amp;amp;amp;amp;", true);
  });
});
