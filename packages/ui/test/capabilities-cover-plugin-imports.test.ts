import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The 12.7.3 Windows smoke pass: the backup wizard's Save did nothing, because the renderer
// called the fs plugin's `exists` and the capability never granted `fs:allow-exists`. Every
// component test mocks the plugins, so no test could see it. This one reads the real imports
// and the real capability file: each plugin function the renderer imports needs its
// `<plugin>:allow-<kebab-name>` permission.

const UI = join(__dirname, "..");
const SRC = join(UI, "src");
const CAPABILITY = join(UI, "src-tauri", "capabilities", "default.json");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx)$/.test(e.name) ? [p] : [];
  });
}

const kebab = (name: string): string => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** `fs:allow-exists` for every `import { exists } from "@tauri-apps/plugin-fs"`, and so on. */
function requiredPermissions(): Map<string, string> {
  const needed = new Map<string, string>();
  const importRe = /import\s*\{([^}]*)\}\s*from\s*"@tauri-apps\/plugin-([a-z-]+)"/g;
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(importRe)) {
      const plugin = m[2] ?? "";
      for (const spec of (m[1] ?? "").split(",")) {
        const name =
          spec
            .trim()
            .split(/\s+as\s+/)[0]
            ?.trim() ?? "";
        if (name === "" || name.startsWith("type ")) continue;
        needed.set(`${plugin}:allow-${kebab(name)}`, file.slice(UI.length + 1));
      }
    }
  }
  return needed;
}

describe("the renderer's capability covers its plugin calls", () => {
  it("grants a permission for every plugin function the renderer imports", () => {
    const granted = new Set(
      (
        JSON.parse(readFileSync(CAPABILITY, "utf8")) as { permissions: unknown[] }
      ).permissions.filter((p): p is string => typeof p === "string"),
    );
    const needed = requiredPermissions();
    expect(needed.size).toBeGreaterThan(0);
    const missing = [...needed]
      .filter(([perm]) => !granted.has(perm))
      .map(([p, f]) => `${p} (${f})`);
    expect(missing).toEqual([]);
  });

  it("derives the permission name the way Tauri spells it", () => {
    expect(kebab("writeTextFile")).toBe("write-text-file");
    expect(kebab("exists")).toBe("exists");
  });
});
