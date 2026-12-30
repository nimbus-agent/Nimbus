import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

// Tauri's dialog plugin replaces `window.confirm` with a function that returns a Promise, which is
// always truthy: `if (!window.confirm(…)) return;` went on without asking anyone. Page tests replace
// the function with one that answers a boolean, so none of them could see it. Use `useConfirm()`.

const SRC = join(__dirname, "..", "src");
const ON_WINDOW = /\b(?:globalThis|window|self)\s*\??\.\s*(?:confirm|alert|prompt)\b/;
const BARE = /(?<![.\w])(?:confirm|alert|prompt)\(/;

function usesBrowserDialog(text: string): boolean {
  // In a file that calls the hook, `confirm(` is the hook's own function.
  return ON_WINDOW.test(text) || (BARE.test(text) && !text.includes("useConfirm()"));
}

describe("the renderer asks with the app's own dialog", () => {
  it("no source file calls the browser's confirm, alert or prompt", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => join(SRC, f));
    expect(files.length).toBeGreaterThan(100);
    const found = files.filter((f) => usesBrowserDialog(readFileSync(f, "utf8")));
    expect(found.map((f) => relative(SRC, f))).toEqual([]);
  });

  it("knows a browser dialog when it sees one", () => {
    const bad = ["if (!globalThis.confirm(q)) return;", "window.alert(x)", "prompt('name')"];
    expect(bad.filter((line) => !usesBrowserDialog(line))).toEqual([]);
    const good = ["const confirm = useConfirm(); await confirm({ title })", "form.prompt(x)"];
    expect(good.filter(usesBrowserDialog)).toEqual([]);
  });
});
