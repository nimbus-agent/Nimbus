import { describe, expect, test } from "bun:test";
import { blankFences, pageSections, sectionSlug } from "./doc-sections.ts";

describe("sectionSlug", () => {
  // Addresses as GitHub renders them for headings of this repository.
  test.each([
    ["`nimbus ask`", "nimbus-ask"],
    ["The `--json` contract", "the---json-contract"],
    [
      "`nimbus connector call <mcp_id> <tool> [--json]`",
      "nimbus-connector-call-mcp_id-tool---json",
    ],
    ["Identity, policy & chat", "identity-policy--chat"],
    ["`nimbus trust maintain …` — running the feed", "nimbus-trust-maintain---running-the-feed"],
    ["Linux repositories (apt / yum)", "linux-repositories-apt--yum"],
    ["See [the `[agents]` table](./x.md) first", "see-the-agents-table-first"],
    ["Rename <br>here, keep `<name>`", "rename-here-keep-name"],
    ["Größe der Datei", "größe-der-datei"],
  ])("%s", (heading, slug) => {
    expect(sectionSlug(heading)).toBe(slug);
  });
});

describe("pageSections", () => {
  test("numbers a repeated heading, and never gives two headings one address", () => {
    const page = "# Page\n## Options\n## Options\n## Options 1\n## Options\n";
    expect([...pageSections(page).keys()]).toEqual([
      "page",
      "options",
      "options-1",
      "options-1-1",
      "options-2",
    ]);
  });

  test("keeps the heading beside its address, and knows an explicit anchor", () => {
    const sections = pageSections('<a id="old-name"></a>\n\n## `nimbus db verify`\n');
    expect(sections.get("nimbus-db-verify")).toBe("`nimbus db verify`");
    expect(sections.has("old-name")).toBe(true);
  });

  test("a comment in a shell example is not a heading", () => {
    const page = "## Real\n\n```bash\n# not a heading\n```\n\n## After\n";
    expect([...pageSections(page).keys()]).toEqual(["real", "after"]);
  });
});

describe("blankFences", () => {
  test("keeps the number of lines", () => {
    const text = "a\n```ts\nb\n```\nc";
    expect(blankFences(text).split("\n")).toEqual(["a", "", "", "", "c"]);
  });

  test("a longer fence holds a shorter one, and a line with a language does not close a fence", () => {
    expect(blankFences("````md\n```\nx\n````\ny")).toBe("\n\n\n\ny");
    expect(blankFences("```\n```ts\nx\n```\ny")).toBe("\n\n\n\ny");
  });

  test("tildes and backticks do not close each other", () => {
    expect(blankFences("~~~\n```\n~~~\ny")).toBe("\n\n\ny");
  });
});
