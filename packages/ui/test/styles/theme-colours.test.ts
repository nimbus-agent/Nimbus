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

  // Windows in light mode drew light text on a white panel: `dark:` follows the system, the app does not.
  test("no component uses a colour made for a light page, or one that follows the system", () => {
    const light =
      /\bdark:[a-z]|\bbg-white(?!\/| rounded-full)|\b(?:text|border)-[a-z]+-\d{2,3}\b|\bbg-[a-z]+-(?:50|100|200|300)\b/g;
    const found = sourceFiles(SRC).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(light)].map(
        (m) => `${m[0]} in ${file.slice(SRC.length + 1)}`,
      ),
    );
    expect(found).toEqual([]);
  });

  test("the page declares a dark colour scheme, so inputs and placeholders are light on dark", () => {
    expect(css).toMatch(/:root\s*\{[^}]*color-scheme:\s*dark/);
  });
});

/** The hex value of `--color-<name>` in index.css. */
function token(name: string): string {
  const m = new RegExp(`^\\s*--color-${name}:\\s*(#[0-9a-f]{6})\\s*;`, "im").exec(css);
  if (!m) throw new Error(`--color-${name} is not a #rrggbb value in index.css`);
  return m[1] as string;
}

/** WCAG 2 contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe("button text contrast (found in the v12.7.1 Windows re-check: white on the accent was 2.9:1)", () => {
  test("text on the accent and on the destructive fill meets WCAG AA (4.5:1)", () => {
    expect(contrast(token("accent-fg"), token("accent"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast("#ffffff", token("danger-fill"))).toBeGreaterThanOrEqual(4.5);
  });

  test("no element draws white text on the accent or on the light danger colour", () => {
    const bad: string[] = [];
    for (const file of sourceFiles(SRC)) {
      for (const m of readFileSync(file, "utf8").matchAll(/className="([^"]*)"/g)) {
        const cls = m[1] as string;
        const white = /\btext-white\b/.test(cls);
        if (white && /bg-\[var\(--color-(accent|danger)\)\]/.test(cls)) {
          bad.push(`${file.slice(SRC.length + 1)}: ${cls}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  // The set-up steps are styled inline, where the check above does not look.
  test("no inline style names white text: a fill has its own text colour", () => {
    const inline = /\bcolor:[^,;\n]*["'](?:white|#fff(?:fff)?)["']/gi;
    const bad = sourceFiles(SRC).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(inline)].map(
        (m) => `${file.slice(SRC.length + 1)}: ${m[0]}`,
      ),
    );
    expect(bad).toEqual([]);
  });
});
