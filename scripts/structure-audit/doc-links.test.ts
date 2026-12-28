import { describe, expect, test } from "bun:test";
import {
  extractMarkdownLinks,
  maskInlineCode,
  sectionIssues,
  sectionReferences,
} from "./doc-links.ts";

describe("maskInlineCode", () => {
  test("blanks span contents", () => {
    const span = "`foo/bar.ts`";
    expect(maskInlineCode(`see ${span} now`)).toBe(`see ${" ".repeat(span.length)} now`);
  });

  test("preserves length exactly, so byte offsets still map to the right line", () => {
    const text = "a `b` c\n`d`\nplain";
    expect(maskInlineCode(text)).toHaveLength(text.length);
    // Newlines outside spans must survive, or the line reporter drifts.
    expect(maskInlineCode(text).split("\n")).toHaveLength(3);
  });

  test("leaves text outside spans untouched", () => {
    expect(maskInlineCode("[real](docs/a.md)")).toBe("[real](docs/a.md)");
  });
});

describe("extractMarkdownLinks", () => {
  test("finds a real markdown link", () => {
    const found = [...extractMarkdownLinks("see [docs](docs/roadmap.md) here")];
    expect(found.map((f) => f.raw)).toEqual(["docs/roadmap.md"]);
  });

  /**
   * `nimbus-file-map.md` describes this very gate as catching "broken
   * `[text](path)` and backtick path refs". Read literally that is a link to a
   * file named `path`, and the gate reported it as a broken reference.
   */
  test("ignores a link that is quoted inside an inline code span", () => {
    const line = "Doc-ref drift audit (broken `[text](path)` and backtick path refs)";
    expect([...extractMarkdownLinks(line)]).toHaveLength(0);
  });

  test("still finds a real link on a line that also quotes syntax", () => {
    const line = "syntax is `[text](path)` — see [the map](docs/architecture.md)";
    expect([...extractMarkdownLinks(line)].map((f) => f.raw)).toEqual(["docs/architecture.md"]);
  });

  test("reports an offset that lands on the right line", () => {
    const text = "line one\nline two\nsee [x](docs/a.md)";
    const [hit] = [...extractMarkdownLinks(text)];
    expect(hit).toBeDefined();
    expect(text.slice(0, hit?.offset ?? 0).split("\n")).toHaveLength(3);
  });
});

const REPO_FILE = "https://github.com/nimbus-agent/Nimbus/blob/main/";

describe("sectionReferences", () => {
  const targets = (text: string, source: string) =>
    sectionReferences(text, source).map((r) => `${r.sourceLine} ${r.target}#${r.section}`);

  test("finds links to a section of another page, of the same page and by GitHub address", () => {
    const text = `[a](./cli/x.md#one)\n[b](#two) and [c](../CLAUDE.md#three)\n[d](${REPO_FILE}docs/y.md#four)`;
    expect(targets(text, "docs/page.md")).toEqual([
      "1 docs/cli/x.md#one",
      "2 docs/page.md#two",
      "2 CLAUDE.md#three",
      "3 docs/y.md#four",
    ]);
  });

  test("leaves alone what names no section, what is quoted, and other sites", () => {
    const text = [
      "[a](./x.md) and `[b](./x.md#quoted)` and [c](https://example.com/x.md#there)",
      "```md",
      "[d](./x.md#in-an-example)",
      "```",
    ].join("\n");
    expect(targets(text, "docs/page.md")).toEqual([]);
  });

  test("on a page of the site only GitHub addresses count, with or without a section", () => {
    const text = `[a](#own) [b](../other/#part) [c](${REPO_FILE}docs/y.md) [d](${REPO_FILE}docs/y.md#four)`;
    expect(targets(text, "packages/docs/src/content/docs/p.mdx")).toEqual([
      "1 docs/y.md#",
      "1 docs/y.md#four",
    ]);
  });
});

describe("sectionIssues", () => {
  const files: Record<string, string> = {
    "docs/a.md": "# A\n\n## `nimbus ask`\n\n## Options\n\n## Options\n",
    "scripts/x.ts": "one line",
  };
  const problems = (text: string) =>
    sectionIssues(sectionReferences(text, "docs/page.md"), (rel) => files[rel]).map(
      (i) => `${i.ref.sourceLine}: ${i.reason}`,
    );

  test("passes a section that is there, a repeated heading included", () => {
    expect(problems("[a](./a.md#nimbus-ask) [b](./a.md#options-1)")).toEqual([]);
  });

  test("names the page and the section that is not there", () => {
    expect(problems("text\n\n[a](./a.md#nimbus-search)")).toEqual([
      '3: docs/a.md has no section "#nimbus-search"',
    ]);
  });

  test("a file named by its GitHub address must exist; a relative path is the path check's business", () => {
    expect(problems(`[a](${REPO_FILE}docs/gone.md) [b](./gone.md#part)`)).toEqual([
      "1: file does not exist",
    ]);
  });

  test("a line of a source file is not a section", () => {
    expect(problems("[a](../scripts/x.ts#L10)")).toEqual([]);
  });
});
