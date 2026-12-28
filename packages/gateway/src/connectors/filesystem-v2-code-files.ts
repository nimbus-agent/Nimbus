import type { Dirent } from "node:fs";
import { readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { compareCodeUnits } from "../security/findings/normalize.ts";
import { isScannedCodeFile, wholeLinesWithin } from "./filesystem-v2-code-symbols.ts";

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

/** The most code files one root's walk lists, unless `code_max_files` says otherwise. */
export const CODE_MAX_FILES_DEFAULT = 2_000;

/** Files a code pass reads before it lets other gateway work run. */
export const FILES_PER_YIELD = 25;

/**
 * A folder that is a Python cache or installed packages by its name alone. The walk never opens one:
 * it can be large, and one that cannot be read must not make the walk incomplete.
 */
export function isThirdPartyCodeDirName(name: string): boolean {
  return name === "__pycache__" || name === "site-packages";
}

/**
 * Whether a folder below the root holds somebody else's code by what is in it, whatever `exclude`
 * says (a user's own `exclude` replaces the default list): a virtual environment, or a Go `vendor`
 * folder.
 */
export function isThirdPartyCodeDir(dir: string, entries: readonly { name: string }[]): boolean {
  const marker = basename(dir) === "vendor" ? "modules.txt" : "pyvenv.cfg";
  return entries.some((e) => String(e.name) === marker);
}

/**
 * A folder's entries in name order. The file system's own order differs between systems, and with a
 * file limit it would decide which files are indexed.
 */
export function inNameOrder<T extends { readonly name: string }>(entries: readonly T[]): T[] {
  return [...entries].sort((a, b) => compareCodeUnits(String(a.name), String(b.name)));
}

export function readDirectoryDirentsOrUndefined(dir: string): Dirent[] | undefined {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

function isSymbolFile(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return CODE_EXT.has(ext) || isScannedCodeFile(name);
}

/**
 * The entries of a folder that the walk goes through, in name order: none for a folder that cannot
 * be read, which makes the walk incomplete, and none for one that holds somebody else's code.
 */
function entriesToWalk(dir: string, depth: number, walk: CodeWalkStatus): Dirent[] {
  const entries = readDirectoryDirentsOrUndefined(dir);
  if (entries === undefined) {
    walk.complete = false;
    return [];
  }
  if (depth > 0 && isThirdPartyCodeDir(dir, entries)) {
    return [];
  }
  return inNameOrder(entries);
}

/** Whether `exclude` names the entry itself or any folder between it and the root. */
export function isExcludedEntry(
  root: string,
  full: string,
  name: string,
  exclude: readonly string[],
): boolean {
  return exclude.includes(name) || isExcluded(relative(root, full), exclude);
}

/** Lists the file, or records that the limit left one out. */
function addCodeFile(found: string[], full: string, maxFiles: number, walk: CodeWalkStatus): void {
  if (found.length >= maxFiles) walk.capped = true;
  else found.push(full);
}

function walkCodeFilesRecursive(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  found: string[],
  dir: string,
  depth: number,
  walk: CodeWalkStatus,
): void {
  if (walk.capped === true || depth > 10) {
    return;
  }
  for (const ent of entriesToWalk(dir, depth, walk)) {
    if (walk.capped) {
      return;
    }
    const name = String(ent.name);
    const full = join(dir, name);
    if (isExcludedEntry(root, full, name, exclude)) {
      continue;
    }
    if (ent.isDirectory()) {
      if (isThirdPartyCodeDirName(name)) continue;
      walkCodeFilesRecursive(root, exclude, maxFiles, found, full, depth + 1, walk);
    } else if (ent.isFile() && isSymbolFile(name)) {
      addCodeFile(found, full, maxFiles, walk);
    }
  }
}

/**
 * Whether a walk saw every directory it tried. A directory that cannot be read sets `complete` to
 * false. Reaching `maxFiles` does NOT: the listing is then the first `maxFiles` files, and the code
 * index is defined as those files (the import pass treats its cap the same way). `capped` is set when
 * one more code file was seen past the limit.
 */
export interface CodeWalkStatus {
  complete: boolean;
  capped?: boolean;
}

export function listCodeFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  walk?: CodeWalkStatus,
): string[] {
  const found: string[] = [];
  walkCodeFilesRecursive(root, exclude, maxFiles, found, root, 0, walk ?? { complete: true });
  return found;
}

export function extractExportedSymbols(
  source: string,
  filePath: string,
): { name: string; kind: string }[] {
  const out: { name: string; kind: string }[] = [];
  const slice = wholeLinesWithin(source, 256_000);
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

/**
 * Like `excerptAroundExportedSymbol` but also returns the 1-based absolute line
 * of the excerpt's first content line (accounting for the leading-whitespace trim),
 * so a scanner can map a body-preview offset back to a real file line. `startLine`
 * is null when the export line is not found (the whole-file flat fallback).
 */
export function excerptWithStartLine(
  source: string,
  symbolName: string,
  maxChars: number,
): { text: string; startLine: number | null } {
  const lines = source.split(/\r?\n/);
  let hit = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!line.includes(symbolName) || !/\bexport\b/.test(line)) continue;
    hit = i;
    break;
  }
  if (hit < 0) {
    const flat = source.replaceAll(/\s+/g, " ").trim();
    return { text: flat.length <= maxChars ? flat : flat.slice(0, maxChars), startLine: null };
  }
  const from = Math.max(0, hit - 6);
  const to = Math.min(lines.length, hit + 10);
  const sliceLines = lines.slice(from, to);
  let firstContent = 0;
  while (firstContent < sliceLines.length && (sliceLines[firstContent] ?? "").trim() === "") {
    firstContent += 1;
  }
  const text = sliceLines.join("\n").trim();
  const startLine = from + firstContent + 1; // 1-based absolute
  return { text: text.length <= maxChars ? text : text.slice(0, maxChars), startLine };
}
