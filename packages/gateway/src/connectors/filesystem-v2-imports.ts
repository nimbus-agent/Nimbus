import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { compareCodeUnits } from "../security/findings/normalize.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  CODE_EXT,
  CODE_MAX_FILES_DEFAULT,
  FILES_PER_YIELD,
  inNameOrder,
  isExcludedEntry,
  isThirdPartyCodeDir,
  isThirdPartyCodeDirName,
} from "./filesystem-v2-code-files.ts";
import { wholeLinesWithin } from "./filesystem-v2-code-symbols.ts";
import type { CountMaps, NumberMap } from "./folder-counts.ts";

/**
 * The `code_import` pass of filesystem v2 (Phase 12 slice 6, U10–U11): one item per code file
 * listing the third-party modules it imports, so a dependency-bot PR can be matched to the code
 * that uses the package.
 *
 * Stale items are pruned PER ROOT, and only for a root whose walk COMPLETED this run: every file
 * listed, stat'ed and (when changed) read without an error. Its walk and readers are its own, and
 * they REPORT failure instead of swallowing it, because a prune that trusted a walk which silently
 * skipped an unreadable directory would delete that directory's items. A root that is missing,
 * unreadable, not a directory, dropped at boot (`mergeRoots` skips a missing folder), switched to
 * `codeIndex = false` or removed from config is never walked, so its items are never touched.
 *
 * Stated bounds: at most `code_max_files` files per root, 2,000 by default (the rest are not indexed, and leave the index) and
 * 200 modules per file; comments and string contents are not parsed, so an import inside a comment
 * counts; Python module names are stored as written, which is not always the distribution name; a
 * schemed specifier is dropped, Deno's `npm:` and `jsr:` included; the items of a root removed from
 * config (or with `codeIndex` off) stay until that root is indexed again and read completely.
 */

const SERVICE_ID = "filesystem";
const ITEM_TYPE = "code_import";
export const IMPORT_MAX_MODULES_PER_FILE = 200;
const IMPORT_MAX_DEPTH = 10;
/** The same read cap the symbol extractor applies. */
const IMPORT_READ_CAP_CHARS = 256_000;
const PREVIEW_MAX_CHARS = 380;
/** npm's own name limit; also applied to Python names. */
const MODULE_MAX_CHARS = 214;

/** One directory entry, as much of `Dirent` as the walk reads. */
export interface ImportDirEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** The pass's filesystem access. Each one THROWS on failure; the pass marks the root incomplete. */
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
// The lookbehind keeps `Array.from("x")` and `obj.require("x")` out. A call's literal may be followed
// by `)` or by `,` (`import("x", { with: … })`); a non-literal first argument never matches.
const JS_FROM = /(?<![\w$.])from\s*(["'])([^"'\r\n]{1,300})\1/g;
const JS_BARE_IMPORT = /(?<![\w$.])import\s*(["'])([^"'\r\n]{1,300})\1/g;
const JS_CALL = /(?<![\w$.])(?:require|import)\s*\(\s*(["'])([^"'\r\n]{1,300})\1\s*[,)]/g;
// Applied to one line at a time, anchored at its start.
const PY_IMPORT = /^[ \t]*import[ \t]+([^#;\r\n]+)/;
const PY_FROM = /^[ \t]*from[ \t]+([\w.]+)[ \t]+import\b/;
const PY_NAME = /^[A-Za-z_]\w*$/;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
/**
 * npm name syntax for the package part (an optional `@scope/`, then a name that starts with a letter
 * or digit). Keeps out Node subpath imports (`#internal`) and path aliases (`~/x`, `@/x`).
 */
const NPM_PACKAGE = /^(?:@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/;

/**
 * Node.js core module names (Node 24 LTS `module.builtinModules`, top-level part, without the
 * `node:`-only modules). A FIXED list, not the runtime's `builtinModules`: Bun's also lists the npm
 * packages `ws` and `undici`, which must stay indexed.
 */
// biome-ignore format: a packed list of names reads better than one name per line
const NODE_BUILTINS: ReadonlySet<string> = new Set([
  "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing",
  "_http_server", "_stream_duplex", "_stream_passthrough", "_stream_readable",
  "_stream_transform", "_stream_wrap", "_stream_writable", "_tls_common", "_tls_wrap",
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants",
  "crypto", "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2",
  "https", "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode",
  "querystring", "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls",
  "trace_events", "tty", "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib",
]);

/** `@scope/pkg/sub` → `@scope/pkg`, `pkg/sub` → `pkg`; relative, schemed, non-npm and built-in → null. */
function normalizeJsSpecifier(raw: string): string | null {
  const spec = raw.trim();
  if (spec === "" || SCHEME.test(spec)) return null;
  const parts = spec.split("/");
  const pkg = spec.startsWith("@") ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : (parts[0] ?? "");
  if (pkg.length > MODULE_MAX_CHARS || !NPM_PACKAGE.test(pkg)) return null;
  return NODE_BUILTINS.has(pkg) ? null : pkg;
}

function finishModules(found: ReadonlySet<string>): string[] {
  return [...found].sort(compareCodeUnits).slice(0, IMPORT_MAX_MODULES_PER_FILE);
}

/** The third-party packages a JS/TS source imports: sorted, unique, at most 200. */
export function extractJsImports(source: string): string[] {
  const slice = wholeLinesWithin(source, IMPORT_READ_CAP_CHARS);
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
  return top.length <= MODULE_MAX_CHARS && PY_NAME.test(top) ? top : null;
}

/** The top-level modules a Python source imports: sorted, unique, at most 200; relative dropped. */
export function extractPythonImports(source: string): string[] {
  const found = new Set<string>();
  for (const line of wholeLinesWithin(source, IMPORT_READ_CAP_CHARS).split("\n")) {
    for (const top of pythonLineModules(line)) found.add(top);
  }
  return finishModules(found);
}

/** One line's modules: a `from X import …` (relative dropped), else an `import a, b as c`. */
function pythonLineModules(line: string): string[] {
  const from = PY_FROM.exec(line);
  if (from !== null) {
    const dotted = from[1] ?? "";
    const top = dotted.startsWith(".") ? null : pythonTopLevel(dotted);
    return top === null ? [] : [top];
  }
  const imp = PY_IMPORT.exec(line);
  if (imp === null) return [];
  const tops: string[] = [];
  for (const clause of (imp[1] ?? "").split(",")) {
    const top = pythonTopLevel(clause.trim().split(/[ \t]/)[0] ?? "");
    if (top !== null) tops.push(top);
  }
  return tops;
}

function isImportFile(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const ext = dot >= 0 ? lower.slice(dot) : "";
  return ext === ".py" || CODE_EXT.has(ext);
}

/** One walked root's share of the run. */
interface RootImportState {
  /** The ids this root's walk wrote or carried forward by mtime. */
  readonly keep: string[];
  /**
   * Files read this run that import nothing. Their item, if an earlier run wrote one, goes only
   * through the prune; so when the root is incomplete their mtimes are taken back out of `next`,
   * or the next run would carry them forward and keep the stale item.
   */
  readonly emptied: string[];
  failed: boolean;
}

/** Run-wide import state: the previous mtimes, the next ones, and each walked root's state. */
export interface ImportRun {
  readonly readers: ImportFsReaders;
  readonly prev: Readonly<Record<string, Record<string, number>>>;
  readonly next: Record<string, Record<string, number>>;
  /** Per root and file, 1 when the file holds an item: the previous run's, and this run's. */
  readonly prevCounts: Readonly<CountMaps>;
  readonly counts: CountMaps;
  /** `rootKey` → state, for the roots walked this run only. */
  readonly roots: Map<string, RootImportState>;
}

export function createImportRun(
  prev: Readonly<Record<string, Record<string, number>>>,
  readers: ImportFsReaders = NODE_IMPORT_FS_READERS,
  prevCounts: Readonly<CountMaps> = {},
): ImportRun {
  return { readers, prev, next: {}, prevCounts, counts: {}, roots: new Map() };
}

function attempt<T>(state: RootImportState, read: () => T): T | undefined {
  try {
    return read();
  } catch {
    state.failed = true;
    return undefined;
  }
}

interface ImportWalk {
  readonly readers: ImportFsReaders;
  readonly state: RootImportState;
  readonly root: string;
  readonly exclude: readonly string[];
  readonly maxFiles: number;
  readonly found: string[];
  /** Set when one more import file was seen past `maxFiles`. */
  capped: boolean;
}

/**
 * The entries of a folder that the walk goes through, in name order: none for a folder that cannot
 * be read, which marks the root incomplete, and none for one that holds somebody else's code.
 */
function importEntriesToWalk(
  walk: ImportWalk,
  dir: string,
  depth: number,
): readonly ImportDirEntry[] {
  const entries = attempt(walk.state, () => walk.readers.readdir(dir));
  if (entries === undefined) return [];
  if (depth > 0 && isThirdPartyCodeDir(dir, entries)) return [];
  return inNameOrder(entries);
}

/** Lists the file, or records that the limit left one out. */
function addImportFile(walk: ImportWalk, full: string): void {
  if (walk.found.length >= walk.maxFiles) walk.capped = true;
  else walk.found.push(full);
}

function walkImportFiles(walk: ImportWalk, dir: string, depth: number): void {
  if (walk.capped || depth > IMPORT_MAX_DEPTH) return;
  for (const ent of importEntriesToWalk(walk, dir, depth)) {
    if (walk.capped) return;
    const name = String(ent.name);
    const full = join(dir, name);
    if (isExcludedEntry(walk.root, full, name, walk.exclude)) continue;
    if (ent.isDirectory()) {
      if (isThirdPartyCodeDirName(name)) continue;
      walkImportFiles(walk, full, depth + 1);
    } else if (ent.isFile() && isImportFile(name)) {
      addImportFile(walk, full);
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

function importIdPrefix(rk: string): string {
  return `imp:${rk}:`;
}

/** One root's import files, with a warning when the limit left some out. */
function listImportFiles(
  ctx: SyncContext,
  walkOf: Omit<ImportWalk, "found" | "capped">,
): readonly string[] {
  const walk: ImportWalk = { ...walkOf, found: [], capped: false };
  walkImportFiles(walk, walk.root, 0);
  if (walk.capped) {
    ctx.logger.warn(
      { maxFiles: walk.maxFiles },
      "filesystem: a root has more files with imports than code_max_files; the rest are not indexed",
    );
  }
  return walk.found;
}

function importsOf(relNorm: string, source: string): string[] {
  return relNorm.toLowerCase().endsWith(".py")
    ? extractPythonImports(source)
    : extractJsImports(source);
}

/**
 * One root's imports. A file whose mtime matches the previous run is skipped and kept; a changed
 * file is read and written when it imports at least one module. A failed readdir, stat or read
 * records nothing for that file (the next run retries it) and marks the ROOT incomplete.
 */
export async function syncFilesystemImportsForRoot(
  ctx: SyncContext,
  run: ImportRun,
  root: {
    readonly path: string;
    readonly exclude: readonly string[];
    readonly rk: string;
    readonly maxFiles?: number;
  },
  now: number,
): Promise<{ upserted: number; bytes: number }> {
  const state: RootImportState = { keep: [], emptied: [], failed: false };
  run.roots.set(root.rk, state);
  const found = listImportFiles(ctx, {
    readers: run.readers,
    state,
    root: root.path,
    exclude: root.exclude,
    maxFiles: root.maxFiles ?? CODE_MAX_FILES_DEFAULT,
  });
  const prev = run.prev[root.rk] ?? {};
  const mtimes: Record<string, number> = {};
  const prevCounts = run.prevCounts[root.rk] ?? {};
  const counts: NumberMap = {};
  let upserted = 0;
  let bytes = 0;
  let read = 0;
  for (const fp of found) {
    const relNorm = relative(root.path, fp).replaceAll("\\", "/");
    const extId = `${importIdPrefix(root.rk)}${relNorm}`;
    counts[relNorm] = prevCounts[relNorm] ?? 0; // kept when the file cannot be read
    const mtime = attempt(state, () => run.readers.mtimeMs(fp));
    if (mtime === undefined) continue;
    const known = prevCounts[relNorm];
    // An older cursor recorded no count, so its files are read once more to have one.
    if (prev[relNorm] === mtime && known !== undefined) {
      mtimes[relNorm] = mtime;
      state.keep.push(extId);
      counts[relNorm] = known;
      continue;
    }
    read += 1;
    if (read % FILES_PER_YIELD === 0) await Bun.sleep(0);
    const src = attempt(state, () => run.readers.readText(fp));
    if (src === undefined) continue;
    bytes += Math.min(src.length, IMPORT_READ_CAP_CHARS);
    const modules = importsOf(relNorm, src);
    mtimes[relNorm] = mtime;
    counts[relNorm] = Math.min(modules.length, 1);
    if (modules.length === 0) {
      state.emptied.push(relNorm);
      continue;
    }
    upsertImportItem(ctx, { extId, root: root.path, relNorm, modules, mtime }, now);
    state.keep.push(extId);
    upserted += 1;
  }
  run.next[root.rk] = mtimes;
  // An incomplete walk prunes nothing, so what it did not reach still has its items.
  run.counts[root.rk] = state.failed ? { ...prevCounts, ...counts } : counts;
  return { upserted, bytes };
}

/**
 * The run's prune, one `replaceItemSet` per root whose walk COMPLETED, narrowed to that root's
 * `imp:<rootKey>:` ids (`replaceItemSet` otherwise sweeps every root's rows). The keep set is
 * therefore this run's ids for completed roots plus every existing id of any other root. A root
 * not walked, or walked with an error, loses nothing. Returns the deleted count.
 */
export function finishImportRun(ctx: SyncContext, run: ImportRun): number {
  let deleted = 0;
  for (const [rk, state] of run.roots) {
    if (!state.failed) {
      deleted += ctx.replaceItemSet(ITEM_TYPE, state.keep, {
        externalIdPrefix: importIdPrefix(rk),
      });
      continue;
    }
    const perRoot = run.next[rk];
    for (const rel of state.emptied) {
      if (perRoot !== undefined) Reflect.deleteProperty(perRoot, rel);
    }
    ctx.logger.warn("filesystem: an import walk was incomplete; its stale code_import items kept");
  }
  return deleted;
}
