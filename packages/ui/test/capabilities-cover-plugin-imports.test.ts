import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";

// The 12.7.3 Windows smoke pass: the backup wizard's Save did nothing, because the renderer
// called the fs plugin's `exists` and the capability never granted `fs:allow-exists`. Every
// component test mocks the plugins, so no test could see it. This one reads the real imports
// and the real capability files: each plugin function the renderer imports needs its
// `<plugin>:allow-<kebab-name>` permission, and each thing a page does to its own window needs
// `core:window:allow-<kebab-name>` (`core:default` only lets a page look at its window: Quick
// Query's `close()` was refused in the real app for as long as it existed).

const UI = join(__dirname, "..");
const SRC = join(UI, "src");
const CAPABILITY_DIR = join(UI, "src-tauri", "capabilities");

interface Capability {
  readonly windows: readonly string[];
  readonly permissions: readonly unknown[];
}

const capabilities = readdirSync(CAPABILITY_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(join(CAPABILITY_DIR, f), "utf8")) as Capability);

/** The permissions the page in `window` holds. */
function grantedTo(window: string): Set<string> {
  return new Set(
    capabilities
      .filter((c) => c.windows.includes(window))
      .flatMap((c) => c.permissions)
      .filter((p): p is string => typeof p === "string"),
  );
}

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

/** Files that reach a window in any way other than `getCurrentWindow().<name>(`, the form read below. */
function otherWindowUses(): string[] {
  return sourceFiles(SRC)
    .filter((file) => {
      const text = readFileSync(file, "utf8");
      const imports = [
        ...text.matchAll(/import\s+([^;]*?)\s+from\s+"@tauri-apps\/api\/(?:window|webview\w*)"/g),
      ].map((m) => m[1]);
      const named = text.match(/\bgetCurrentWindow\b/g)?.length ?? 0;
      const called = text.match(/\bgetCurrentWindow\(\)\s*\.\s*\w+\(/g)?.length ?? 0;
      return imports.some((i) => i !== "{ getCurrentWindow }") || named !== imports.length + called;
    })
    .map((file) => basename(file));
}

/** The files that call `getCurrentWindow().<name>(`, by name. Event methods need no permission of their own. */
function ownWindowCalls(): Map<string, string[]> {
  const calls = new Map<string, string[]>();
  for (const file of sourceFiles(SRC)) {
    for (const m of readFileSync(file, "utf8").matchAll(/getCurrentWindow\(\)\s*\.\s*(\w+)\(/g)) {
      const name = m[1] ?? "";
      if (name === "listen" || name === "once" || /^on[A-Z]/.test(name)) continue;
      calls.set(name, [...(calls.get(name) ?? []), basename(file)]);
    }
  }
  return calls;
}

describe("the renderer's capability covers its plugin calls", () => {
  it("grants a permission for every plugin function the renderer imports", () => {
    const granted = grantedTo("main");
    const needed = requiredPermissions();
    expect(needed.size).toBeGreaterThan(0);
    const missing = [...needed]
      .filter(([perm]) => !granted.has(perm))
      .map(([p, f]) => `${p} (${f})`);
    expect(missing).toEqual([]);
  });

  it("lets the Quick Query popup close itself, the one thing a page does to its window", () => {
    expect(otherWindowUses()).toEqual([]);
    expect([...ownWindowCalls()]).toEqual([["close", ["QuickQuery.tsx"]]]);
    expect([...grantedTo("quick-query")]).toContain("core:window:allow-close");
    for (const other of ["main", "hitl-popup"]) {
      expect([...grantedTo(other)]).not.toContain("core:window:allow-close");
    }
  });

  it("derives the permission name the way Tauri spells it", () => {
    expect(kebab("writeTextFile")).toBe("write-text-file");
    expect(kebab("exists")).toBe("exists");
  });
});
