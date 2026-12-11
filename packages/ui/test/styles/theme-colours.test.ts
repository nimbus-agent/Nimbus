import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const SRC = join(import.meta.dirname, "..", "..", "src");
const css = readFileSync(join(SRC, "index.css"), "utf8");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx?|css)$/.test(name)) out.push(full);
  }
  return out;
}

describe("theme colours (found in the v12.7.0 Windows smoke: the Backup dialog was black on black)", () => {
  test("every --color-* variable a component uses is defined in index.css", () => {
    const defined = new Set([...css.matchAll(/^\s*(--color-[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
    const missing = new Map<string, string>();
    for (const file of sourceFiles(SRC)) {
      for (const m of readFileSync(file, "utf8").matchAll(/var\((--color-[a-z0-9-]+)\)/g)) {
        const name = m[1] as string;
        if (!defined.has(name) && !missing.has(name)) missing.set(name, file.slice(SRC.length + 1));
      }
    }
    expect([...missing].map(([name, file]) => `${name} (first used in ${file})`)).toEqual([]);
  });

  test("a <dialog> takes the app's text colour, not the browser's CanvasText", () => {
    expect(css).toMatch(/dialog\s*\{[^}]*color:\s*var\(--color-fg\)/);
  });

  test("the page declares a dark colour scheme, so inputs and placeholders are light on dark", () => {
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*dark/);
  });
});
