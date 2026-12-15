import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, relative } from "node:path";

import { REPLACE_ITEM_SET_MAX_KEEP } from "../index/item-set-store.ts";
import type { SyncContext } from "../sync/types.ts";
import { CODE_EXT, isExcluded } from "./filesystem-v2-code-files.ts";

/**
 * The `code_import` pass of filesystem v2 (Phase 12 slice 6, U10–U11): one item per code file
 * listing the third-party modules it imports, so a dependency-bot PR can be matched to the code
 * that uses the package.
 *
 * Its walk and readers are its own, and they REPORT failure instead of swallowing it: the run
 * prunes stale items with `replaceItemSet`, and a prune that trusted a walk which silently skipped
 * an unreadable directory would delete that directory's items. Any read failure, and any
 * `codeIndex` root that is missing or not a directory, marks the run incomplete, and an incomplete
 * run never prunes.
 *
 * Stated bounds: at most 200 files per root (the rest are not indexed, and leave the index) and
 * 200 modules per file; comments and string contents are not parsed, so an import inside a comment
 * counts; Python module names are stored as written, which is not always the distribution name.
 */

const SERVICE_ID = "filesystem";
const ITEM_TYPE = "code_import";
export const IMPORT_MAX_FILES_PER_ROOT = 200;
export const IMPORT_MAX_MODULES_PER_FILE = 200;
const IMPORT_MAX_DEPTH = 10;
/** The same read cap the symbol extractor applies. */
const IMPORT_READ_CAP_CHARS = 256_000;
const PREVIEW_MAX_CHARS = 380;
/** npm's own name limit; also applied to Python names. */
const MODULE_MAX_CHARS = 214;
const UNSAFE_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]/u;

/** One directory entry, as much of `Dirent` as the walk reads. */
export interface ImportDirEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** The pass's filesystem access. Each one THROWS on failure; the pass turns a throw into "incomplete". */
export interface ImportFsReaders {
  readdir(dir: string): readonly ImportDirEntry[];
  mtimeMs(path: string): number;
  readText(path: string): string;
}

export const NODE_IMPORT_FS_READERS: ImportFsReaders = {
  readdir: (dir) => readdirSync(dir, { withFileTypes: true }),
  mtimeMs: (path) => statSync(path).mtimeMs,
  readText: (path) => readFileSync(path, "utf8"),
};

// Each pattern starts at a fixed keyword, has no nested quantifier, and bounds the specifier at 300
// characters, so a match attempt costs at most a few hundred steps and a file is linear in its size.
// The lookbehind keeps `Array.from("x")` and `obj.require("x")` out.
const JS_FROM = /(?<![\w$.])from\s*(["'])([^"'\r\n]{1,300})\1/g;
const JS_BARE_IMPORT = /(?<![\w$.])import\s*(["'])([^"'\r\n]{1,300})\1/g;
const JS_CALL = /(?<![\w$.])(?:require|import)\s*\(\s*(["'])([^"'\r\n]{1,300})\1\s*\)/g;
// Applied to one line at a time, anchored at its start.
const PY_IMPORT = /^[ \t]*import[ \t]+([^#;\r\n]+)/;
const PY_FROM = /^[ \t]*from[ \t]+([\w.]+)[ \t]+import\b/;
const PY_NAME = /^[A-Za-z_]\w*$/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

const NODE_BUILTINS: ReadonlySet<string> = new Set(
  builtinModules.map((m) => (m.startsWith("node:") ? m.slice("node:".length) : m)),
);

function safeName(name: string): boolean {
  return name !== "" && name.length <= MODULE_MAX_CHARS && !UNSAFE_CHAR.test(name);
}

/** `@scope/pkg/sub` → `@scope/pkg`, `pkg/sub` → `pkg`; relative, schemed and built-in → null. */
function normalizeJsSpecifier(raw: string): string | null {
  const spec = raw.trim();
  if (spec === "" || spec.startsWith(".") || spec.startsWith("/") || SCHEME.test(spec)) return null;
  const parts = spec.split("/");
  let pkg: string;
  if (spec.startsWith("@")) {
    const name = parts[1] ?? "";
    if (name === "") return null;
    pkg = `${parts[0] ?? ""}/${name}`;
  } else {
    pkg = parts[0] ?? "";
  }
  if (NODE_BUILTINS.has(pkg) || NODE_BUILTINS.has(spec)) return null;
  return safeName(pkg) ? pkg : null;
}

function finishModules(found: ReadonlySet<string>): string[] {
  return [...found].sort().slice(0, IMPORT_MAX_MODULES_PER_FILE);
}

/** The third-party packages a JS/TS source imports: sorted, unique, at most 200. */
export function extractJsImports(source: string): string[] {
  const slice = source.slice(0, IMPORT_READ_CAP_CHARS);
  const found = new Set<string>();
  for (const re of [JS_FROM, JS_BARE_IMPORT, JS_CALL]) {
    for (const m of slice.matchAll(re)) {
      const pkg = normalizeJsSpecifier(m[2] ?? "");
      if (pkg !== null) found.add(pkg);
    }
  }
  return finishModules(found);
}

function pythonTopLevel(dotted: string): string | null {
  const top = dotted.trim().split(".")[0] ?? "";
  return PY_NAME.test(top) && safeName(top) ? top : null;
}

/** The top-level modules a Python source imports: sorted, unique, at most 200; relative dropped. */
export function extractPythonImports(source: string): string[] {
  const found = new Set<string>();
  for (const line of source.slice(0, IMPORT_READ_CAP_CHARS).split("\n")) {
    const from = PY_FROM.exec(line);
    if (from !== null) {
      const top = (from[1] ?? "").startsWith(".") ? null : pythonTopLevel(from[1] ?? "");
      if (top !== null) found.add(top);
      continue;
    }
    const imp = PY_IMPORT.exec(line);
    if (imp === null) continue;
    for (const clause of (imp[1] ?? "").split(",")) {
      const top = pythonTopLevel(clause.trim().split(/[ \t]/)[0] ?? "");
      if (top !== null) found.add(top);
    }
  }
  return finishModules(found);
}

function isImportFile(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return ext === ".py" || CODE_EXT.has(ext);
}

/** Run-wide import state: the previous mtimes, the next ones, the ids to keep, and the incomplete flag. */
export interface ImportRun {
  readonly readers: ImportFsReaders;
  readonly prev: Readonly<Record<string, Record<string, number>>>;
  readonly next: Record<string, Record<string, number>>;
  readonly keep: string[];
  /**
   * Files read this run that import nothing (`[rootKey, relPath]`). Their item, if an earlier run
   * wrote one, goes only through the prune; so when the run is incomplete their mtimes are taken
   * back out of `next`, or the next run would carry them forward and keep the stale item.
   */
  readonly emptied: [string, string][];
  incomplete: boolean;
}

export function createImportRun(
  prev: Readonly<Record<string, Record<string, number>>>,
  readers: ImportFsReaders = NODE_IMPORT_FS_READERS,
): ImportRun {
  return { readers, prev, next: {}, keep: [], emptied: [], incomplete: false };
}

/** A `codeIndex` root that is missing or not a directory: its items must survive this run. */
export function markImportRootUnavailable(run: ImportRun): void {
  run.incomplete = true;
}

function attempt<T>(run: ImportRun, read: () => T): T | undefined {
  try {
    return read();
  } catch {
    run.incomplete = true;
    return undefined;
  }
}

function walkImportFiles(
  run: ImportRun,
  walk: { readonly root: string; readonly exclude: readonly string[]; readonly found: string[] },
  dir: string,
  depth: number,
): void {
  if (walk.found.length >= IMPORT_MAX_FILES_PER_ROOT || depth > IMPORT_MAX_DEPTH) return;
  const entries = attempt(run, () => run.readers.readdir(dir));
  if (entries === undefined) return;
  for (const ent of entries) {
    if (walk.found.length >= IMPORT_MAX_FILES_PER_ROOT) return;
    const name = String(ent.name);
    if (walk.exclude.includes(name)) continue;
    const full = join(dir, name);
    if (isExcluded(relative(walk.root, full), walk.exclude)) continue;
    if (ent.isDirectory()) {
      walkImportFiles(run, walk, full, depth + 1);
    } else if (ent.isFile() && isImportFile(name)) {
      walk.found.push(full);
    }
  }
}

function upsertImportItem(
  ctx: SyncContext,
  item: { extId: string; root: string; relNorm: string; modules: string[]; mtime: number },
  now: number,
): void {
  const preview: string[] = [];
  let length = 0;
  for (const m of item.modules) {
    const add = (preview.length === 0 ? 0 : 1) + m.length;
    if (length + add > PREVIEW_MAX_CHARS) break;
    preview.push(m);
    length += add;
  }
  ctx.upsertItem({
    service: SERVICE_ID,
    type: ITEM_TYPE,
    externalId: item.extId,
    title: item.relNorm,
    bodyPreview: preview.join("\n"),
    url: null,
    canonicalUrl: null,
    modifiedAt: item.mtime,
    authorId: null,
    metadata: { repoRoot: item.root, file: item.relNorm, modules: item.modules },
    pinned: false,
    syncedAt: now,
  });
}

/**
 * One root's imports. A file whose mtime matches the previous run is skipped and kept; a changed
 * file is read and written when it imports at least one module. A failed stat or read records
 * nothing for that file (the next run retries it) and marks the run incomplete.
 */
export function syncFilesystemImportsForRoot(
  ctx: SyncContext,
  run: ImportRun,
  root: { readonly path: string; readonly exclude: readonly string[]; readonly rk: string },
  now: number,
): { upserted: number; bytes: number } {
  const found: string[] = [];
  walkImportFiles(run, { root: root.path, exclude: root.exclude, found }, root.path, 0);
  const prev = run.prev[root.rk] ?? {};
  const mtimes: Record<string, number> = {};
  let upserted = 0;
  let bytes = 0;
  for (const fp of found) {
    const relNorm = relative(root.path, fp).replaceAll("\\", "/");
    const extId = `imp:${root.rk}:${relNorm}`;
    const mtime = attempt(run, () => run.readers.mtimeMs(fp));
    if (mtime === undefined) continue;
    if (prev[relNorm] === mtime) {
      mtimes[relNorm] = mtime;
      run.keep.push(extId);
      continue;
    }
    const src = attempt(run, () => run.readers.readText(fp));
    if (src === undefined) continue;
    bytes += Math.min(src.length, IMPORT_READ_CAP_CHARS);
    const modules = relNorm.toLowerCase().endsWith(".py")
      ? extractPythonImports(src)
      : extractJsImports(src);
    mtimes[relNorm] = mtime;
    if (modules.length === 0) {
      run.emptied.push([root.rk, relNorm]);
      continue;
    }
    upsertImportItem(ctx, { extId, root: root.path, relNorm, modules, mtime }, now);
    run.keep.push(extId);
    upserted += 1;
  }
  run.next[root.rk] = mtimes;
  return { upserted, bytes };
}

/**
 * The run's one prune: every `code_import` row not kept by this run's walks is deleted, across all
 * roots (`replaceItemSet` sweeps the whole (service, type) pair), so a root removed from config or
 * with `codeIndex` turned off loses its imports. Skipped, deleting nothing, when the run is
 * incomplete or the keep set exceeds the capability's guard. Returns the deleted count.
 */
export function finishImportRun(ctx: SyncContext, run: ImportRun): number {
  let skipped: string | null = null;
  if (run.incomplete) skipped = "an import walk was incomplete";
  else if (run.keep.length > REPLACE_ITEM_SET_MAX_KEEP) skipped = "too many items for one prune";
  if (skipped === null) return ctx.replaceItemSet(ITEM_TYPE, run.keep);
  for (const [rk, rel] of run.emptied) {
    const perRoot = run.next[rk];
    if (perRoot !== undefined) Reflect.deleteProperty(perRoot, rel);
  }
  ctx.logger.warn(`filesystem: ${skipped}; stale code_import items kept this run`);
  return 0;
}
