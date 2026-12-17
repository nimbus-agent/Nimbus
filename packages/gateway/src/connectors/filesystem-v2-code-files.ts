import type { Dirent } from "node:fs";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * The code-file listing and exported-symbol extraction of filesystem v2, shared by the symbol pass
 * (`filesystem-v2-sync.ts`) and the import pass (`filesystem-v2-imports.ts`). Moved unchanged out
 * of `filesystem-v2-sync.ts` (Phase 12 slice 6, U12).
 */

export function isExcluded(relPath: string, exclude: readonly string[]): boolean {
  const norm = relPath.replaceAll("\\", "/");
  const parts = norm.split("/");
  for (const p of parts) {
    if (exclude.includes(p)) {
      return true;
    }
  }
  return false;
}

export const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

export function readDirectoryDirentsOrUndefined(dir: string): Dirent[] | undefined {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

function pushIfCodeExtensionFile(name: string, full: string, found: string[]): void {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  if (CODE_EXT.has(ext)) {
    found.push(full);
  }
}

function walkCodeFilesRecursive(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  found: string[],
  dir: string,
  depth: number,
): void {
  if (found.length >= maxFiles || depth > 10) {
    return;
  }
  const entries = readDirectoryDirentsOrUndefined(dir);
  if (entries === undefined) {
    return;
  }
  for (const ent of entries) {
    if (found.length >= maxFiles) {
      return;
    }
    const name = String(ent.name);
    if (exclude.includes(name)) {
      continue;
    }
    const full = join(dir, name);
    const rel = relative(root, full);
    if (isExcluded(rel, exclude)) {
      continue;
    }
    if (ent.isDirectory()) {
      walkCodeFilesRecursive(root, exclude, maxFiles, found, full, depth + 1);
    } else if (ent.isFile()) {
      pushIfCodeExtensionFile(name, full, found);
    }
  }
}

export function listCodeFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
): string[] {
  const found: string[] = [];
  walkCodeFilesRecursive(root, exclude, maxFiles, found, root, 0);
  return found;
}

export function extractExportedSymbols(
  source: string,
  filePath: string,
): { name: string; kind: string }[] {
  const out: { name: string; kind: string }[] = [];
  const max = Math.min(source.length, 256_000);
  const slice = source.slice(0, max);
  const exportFn = /export\s+async\s+function\s+(\w+)/g;
  const exportFn2 = /export\s+function\s+(\w+)/g;
  const exportConst = /export\s+const\s+(\w+)/g;
  const exportClass = /export\s+class\s+(\w+)/g;
  const exportType = /export\s+type\s+(\w+)/g;
  // `export default ...` — every regex above requires `export` to be followed DIRECTLY by the
  // declaration keyword, so the whole `default` family matched none of them and a module whose
  // entire public surface is a default export indexed ZERO symbols (#1388). That is not an edge
  // case: it is the ordinary shape of a small npm package, a React component and most config
  // modules. Found by running the Gate 1 runbook against sindresorhus/is-plain-obj, whose
  // `index.js` is exactly `export default function isPlainObject(value) {`.
  //
  // These cannot double-count against the five above: an intervening `default` (and, for the
  // async form, an intervening `async`) means only one pattern can match any given site.
  // An ANONYMOUS default (`export default { … }`, `export default () => …`) still yields
  // nothing — there is no name to record, and inventing one from the filename is a separate
  // design question, not a bug fix.
  const exportDefaultAsyncFn = /export\s+default\s+async\s+function\s+(\w+)/g;
  const exportDefaultFn = /export\s+default\s+function\s+(\w+)/g;
  const exportDefaultClass = /export\s+default\s+class\s+(\w+)/g;
  const add = (re: RegExp, kind: string): void => {
    re.lastIndex = 0;
    for (;;) {
      const m = re.exec(slice);
      if (m === null) {
        break;
      }
      const n = m[1];
      if (n !== undefined && n !== "") {
        out.push({ name: n, kind });
      }
    }
  };
  add(exportFn, "function");
  add(exportFn2, "function");
  add(exportConst, "const");
  add(exportClass, "class");
  add(exportType, "type");
  add(exportDefaultAsyncFn, "function");
  add(exportDefaultFn, "function");
  add(exportDefaultClass, "class");
  if (out.length === 0 && filePath !== "") {
    return [];
  }
  return out;
}
