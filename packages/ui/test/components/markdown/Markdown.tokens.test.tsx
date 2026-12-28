import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown } from "../../../src/components/markdown/Markdown";

function renderMd(text: string): HTMLElement {
  return render(<Markdown text={text} />).container;
}

describe("Markdown: inline and block tokens", () => {
  it("renders emphasis, strikethrough, line breaks and an escaped character", () => {
    const c = renderMd("*a* ~~b~~ \\[c  \nd");
    expect(c.querySelector("em")?.textContent).toBe("a");
    expect(c.querySelector("del")?.textContent).toBe("b");
    expect(c.querySelector("br")).not.toBeNull();
    expect(c.textContent).toContain("[c");
    expect(c.textContent).not.toContain("\\[");
  });

  it("shows a link's URL only when the label does not already say it", () => {
    const named = renderMd("[docs](https://example.test/a)");
    expect(named.textContent).toBe("docs (https://example.test/a)");
    const bare = renderMd("<https://example.test/b>");
    expect(bare.textContent).toBe("https://example.test/b");
    const empty = renderMd("[](https://example.test/c)");
    expect(empty.textContent).toBe(" (https://example.test/c)");
    expect(named.querySelector("a")).toBeNull();
  });

  it("shows task markers as text in tight and loose lists, never as inputs", () => {
    const tight = renderMd("- [x] done\n- [ ] open");
    expect(tight.textContent).toContain("[x] done");
    expect(tight.textContent).toContain("[ ] open");
    const loose = renderMd("1. [x] done\n\n2. [ ] open");
    expect(loose.querySelector("ol")).not.toBeNull();
    expect(loose.textContent).toContain("[x]");
    expect(loose.querySelector("input")).toBeNull();
  });

  it("renders quotes and rules, and drops a link definition", () => {
    const c = renderMd("> quoted\n\n---\n\n[ref]: https://example.test/def");
    expect(c.querySelector("blockquote")?.textContent).toBe("quoted");
    expect(c.querySelector("hr")).not.toBeNull();
    expect(c.textContent).not.toContain("example.test/def");
  });

  it("keeps identical table headers, rows and cells apart", () => {
    const c = renderMd("| a | a |\n| - | - |\n| x | x |\n| x | x |");
    expect(c.querySelectorAll("th")).toHaveLength(2);
    expect(c.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(c.querySelectorAll("td")).toHaveLength(4);
  });
});
