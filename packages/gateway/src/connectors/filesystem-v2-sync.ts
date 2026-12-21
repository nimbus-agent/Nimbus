import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import { extensionProcessEnv } from "../extensions/spawn-env.ts";
import { MEDIA_EXTENSIONS, mediaExtensionModality } from "../multimodal/media-source-registry.ts";
import type { MediaModality } from "../multimodal/media-types.ts";
import { type BlameRow, parseBlamePorcelain } from "../security/blame-store.ts";
import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { isExcluded, readDirectoryDirentsOrUndefined } from "./filesystem-v2-code-files.ts";
import {
  createImportRun,
  finishImportRun,
  type ImportFsReaders,
  type ImportRun,
  syncFilesystemImportsForRoot,
} from "./filesystem-v2-imports.ts";
import { type CodeMtimeMap, syncFilesystemCodeSymbolsForRoot } from "./filesystem-v2-symbols.ts";
import { buildGitCommitMetadata } from "./git-commit-meta.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";

const SERVICE_ID = "filesystem";
const CURSOR_PREFIX = "nimbus-fsv2:";

type FsCursorV1 = {
  tips: Record<string, string>;
  /**
   * `rootKey` → the file mtimes the code index last ran against. Absent in a cursor written
   * before the gate landed, which decodes to `{}` — "nothing known yet" — so an upgrade
   * re-indexes once and is then quiet.
   */
  codeMtimes: Record<string, CodeMtimeMap>;
  /** The same shape for the `code_import` pass (slice 6, U10); absent in an older cursor. */
  importMtimes: Record<string, CodeMtimeMap>;
};

function encodeCursor(c: FsCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function emptyCursor(): FsCursorV1 {
  return { tips: {}, codeMtimes: {}, importMtimes: {} };
}

/** Numbers only, and finite: a corrupt entry must re-index rather than skip. */
function decodeCodeMtimes(raw: unknown): Record<string, CodeMtimeMap> {
  const out: Record<string, CodeMtimeMap> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, files] of Object.entries(raw as Record<string, unknown>)) {
    if (files === null || typeof files !== "object" || Array.isArray(files)) continue;
    const perRoot: CodeMtimeMap = {};
    for (const [rel, mtime] of Object.entries(files as Record<string, unknown>)) {
      if (typeof mtime === "number" && Number.isFinite(mtime)) perRoot[rel] = mtime;
    }
    out[key] = perRoot;
  }
  return out;
}

function decodeCursor(raw: string | null): FsCursorV1 {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return emptyCursor();
  }
  const tipsRaw = rec["tips"];
  const tips: Record<string, string> = {};
  if (tipsRaw !== null && typeof tipsRaw === "object" && !Array.isArray(tipsRaw)) {
    for (const [k, v] of Object.entries(tipsRaw as Record<string, unknown>)) {
      if (typeof v === "string" && v !== "") {
        tips[k] = v;
      }
    }
  }
  return {
    tips,
    codeMtimes: decodeCodeMtimes(rec["codeMtimes"]),
    importMtimes: decodeCodeMtimes(rec["importMtimes"]),
  };
}

function isGitRepo(root: string): boolean {
  return existsSync(join(root, ".git"));
}

function rootKey(root: string): string {
  return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

export async function gitLogRecords(
  root: string,
  maxCount: number,
  spawn: SpawnFn = Bun.spawn,
): Promise<
  { sha: string; ct: number; subject: string; authorEmail: string; authorName: string }[]
> {
  const args = [
    "git",
    "-C",
    root,
    "log",
    `--max-count=${String(maxCount)}`,
    "-z",
    "--pretty=format:%H%x00%ct%x00%s%x00%ae%x00%an",
  ];
  const proc = spawn(args, {
    env: extensionProcessEnv({}),
    stdout: "pipe",
    stderr: "pipe",
    // The detached Gateway has no console of its own, so an unhidden child gets a visible
    // window on Windows. See `gitBlameLinePorcelain` below for why that adds up here.
    windowsHide: true,
  });
  const code = await proc.exited;
  const out = await new Response(proc.stdout).text();
  if (code !== 0) {
    return [];
  }
  // Keep empty fields in place (an empty author email must not shift later fields); only the
  // trailing empty chunk left by a final terminator is dropped.
  const chunks = out.split("\0");
  if (chunks.at(-1) === "") {
    chunks.pop();
  }
  const outList: {
    sha: string;
    ct: number;
    subject: string;
    authorEmail: string;
    authorName: string;
  }[] = [];
  for (let i = 0; i + 4 < chunks.length; i += 5) {
    const sha = chunks[i] ?? "";
    const ctRaw = chunks[i + 1] ?? "0";
    const subject = chunks[i + 2] ?? "";
    const authorEmail = chunks[i + 3] ?? "";
    const authorName = chunks[i + 4] ?? "";
    if (sha.length !== 40) {
      continue;
    }
    const ct = Number.parseInt(ctRaw, 10);
    outList.push({
      sha,
      ct: Number.isFinite(ct) ? ct * 1000 : Date.now(),
      subject,
      authorEmail,
      authorName,
    });
  }
  return outList;
}

function listPackageJsonFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= maxFiles || depth > 8) {
      return;
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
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
        walk(full, depth + 1);
      } else if (ent.isFile() && name === "package.json") {
        found.push(full);
      }
    }
  };
  walk(root, 0);
  return found;
}

function parsePackageJsonDeps(path: string): { name: string; version: string; kind: string }[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  let j: unknown;
  try {
    j = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (j === null || typeof j !== "object" || Array.isArray(j)) {
    return [];
  }
  const rec = j as Record<string, unknown>;
  const out: { name: string; version: string; kind: string }[] = [];
  const dep = rec["dependencies"];
  const devDep = rec["devDependencies"];
  const add = (o: unknown, kind: string): void => {
    if (o === null || typeof o !== "object" || Array.isArray(o)) {
      return;
    }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (typeof v === "string" && k !== "") {
        out.push({ name: k, version: v, kind });
      }
    }
  };
  add(dep, "dependency");
  add(devDep, "devDependency");
  return out;
}

/**
 * Indexes the root's recent commits, skipping the whole list when HEAD has not moved.
 *
 * `nextTips` was RECORDED on every run and never READ back, so the cursor field that exists to
 * prevent this was inert and all 40 commits were re-upserted every tick whether or not anything
 * had been committed. Found by benchmarking the code-symbol gate against a real repo: that gate
 * correctly skipped all 120 files while the run still reported 40 upserts, all of them here.
 *
 * The `git log` itself still runs — it is one cheap subprocess, and it is also how HEAD is
 * learned. What it no longer does is rewrite 40 byte-identical rows behind it.
 */
async function syncFilesystemGitCommits(
  ctx: SyncContext,
  root: string,
  rk: string,
  now: number,
  nextTips: Record<string, string>,
  prevTip: string | undefined,
): Promise<{ upserted: number; bytes: number }> {
  if (!isGitRepo(root)) {
    return { upserted: 0, bytes: 0 };
  }
  const commits = await gitLogRecords(root, 40);
  const head = commits[0]?.sha;
  if (head !== undefined && head === prevTip) {
    // HEAD is where we left it, so the 40 rows below would be byte-identical. Keep the tip so
    // the next run compares against the same value.
    nextTips[`git:${root}`] = head;
    return { upserted: 0, bytes: 0 };
  }
  let upserted = 0;
  const bytes = commits.length * 80;
  for (const c of commits) {
    const externalId = `${c.sha}_${rk}`;
    const authorId =
      c.authorEmail === ""
        ? null
        : ctx.resolvePerson({
            canonicalEmail: c.authorEmail,
            ...(c.authorName === "" ? {} : { displayName: c.authorName }),
          });
    ctx.upsertItem({
      service: SERVICE_ID,
      type: "git_commit",
      externalId,
      title: c.subject.length > 200 ? c.subject.slice(0, 200) : c.subject,
      bodyPreview: c.sha,
      url: null,
      canonicalUrl: null,
      modifiedAt: c.ct,
      authorId,
      metadata: buildGitCommitMetadata(
        { repoRoot: root, sha: c.sha, subject: c.subject },
        { authorEmail: c.authorEmail },
      ),
      pinned: false,
      syncedAt: now,
    });
    upserted += 1;
  }
  if (commits.length > 0 && commits[0] !== undefined) {
    nextTips[`git:${root}`] = commits[0].sha;
  }
  return { upserted, bytes };
}

function syncFilesystemPackageDeps(
  ctx: SyncContext,
  root: string,
  exclude: readonly string[],
  rk: string,
  now: number,
): { upserted: number; bytes: number } {
  let upserted = 0;
  let bytes = 0;
  const manifests = listPackageJsonFiles(root, exclude, 80);
  for (const manifestPath of manifests) {
    const deps = parsePackageJsonDeps(manifestPath);
    bytes += deps.length * 40;
    const rel = relative(root, manifestPath);
    for (const d of deps) {
      const extId = `dep:${rk}:${rel.replaceAll("\\", "/")}:${d.name}:${d.kind}`;
      ctx.upsertItem({
        service: SERVICE_ID,
        type: "dependency",
        externalId: extId,
        title: `${d.name}@${d.version}`,
        bodyPreview: d.kind,
        url: null,
        canonicalUrl: null,
        modifiedAt: now,
        authorId: null,
        metadata: {
          packageName: d.name,
          version: d.version,
          kind: d.kind,
          manifestPath: rel,
          repoRoot: root,
        },
        pinned: false,
        syncedAt: now,
      });
      upserted += 1;
    }
  }
  return { upserted, bytes };
}

// Blame the indexed excerpt ranges so a security-scan finding can be attributed
// to the commit that introduced the line. Git-only; bounded by MAX_BLAME_LINES.
async function blameIndexedExcerptRanges(
  ctx: SyncContext,
  root: string,
  relNorm: string,
  blameRanges: readonly BlameRange[],
): Promise<void> {
  const merged = mergeRanges(blameRanges);
  const covered = merged.reduce((n, r) => n + (r.to - r.from + 1), 0);
  if (covered <= MAX_BLAME_LINES) {
    const rows = await gitBlameLinePorcelain(root, relNorm, merged);
    if (rows.length > 0) ctx.upsertBlameLines(root, relNorm, rows);
  }
}

export interface FoundMediaFile {
  readonly path: string;
  readonly modality: MediaModality;
}

/**
 * `sourceMime` on a derived understanding item comes from here.
 *
 * Returns null rather than `application/octet-stream` for an unknown extension: a wrong MIME is
 * worse than an absent one, because a reader cannot tell a guess from a fact.
 */
const MEDIA_MIME_TYPES: ReadonlyMap<string, string> = new Map([
  [".mp4", "video/mp4"],
  [".mov", "video/quicktime"],
  [".m4v", "video/x-m4v"],
  [".webm", "video/webm"],
  [".mkv", "video/x-matroska"],
  [".mp3", "audio/mpeg"],
  [".m4a", "audio/mp4"],
  [".wav", "audio/wav"],
  [".flac", "audio/flac"],
  [".ogg", "audio/ogg"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
  [".tiff", "image/tiff"],
]);

export function mimeTypeForMediaExtension(ext: string): string | null {
  return MEDIA_MIME_TYPES.get(ext.toLowerCase()) ?? null;
}

/**
 * Media files under a root, capped and exclude-aware.
 *
 * Separate from the code walk because the two answer different questions: the code walk indexes
 * SYMBOLS inside a file, this indexes the file ITSELF as an artifact whose body arrives later from
 * the understanding pass. `maxFiles` is load-bearing — a root pointed at a photo library is
 * otherwise unbounded (spec § 12.4).
 *
 * Exclusion applies BOTH checks the code walk applies, so the two stay one behaviour.
 */
export function collectMediaFiles(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
): FoundMediaFile[] {
  const found: FoundMediaFile[] = [];
  walkMediaFilesRecursive(root, exclude, maxFiles, found, root, 0);
  return found;
}

/**
 * What the walk should do with ONE directory entry. A closed union rather than a bare
 * `FoundMediaFile | undefined`, because "descend into it" and "ignore it" are different answers
 * and collapsing them is how a directory silently stops being traversed.
 */
type MediaWalkStep =
  | { readonly kind: "ignore" }
  | { readonly kind: "descend"; readonly dir: string }
  | { readonly kind: "media"; readonly file: FoundMediaFile };

const IGNORE_ENTRY: MediaWalkStep = { kind: "ignore" };

/**
 * Classify one directory entry, applying BOTH exclusion checks the code walk applies (bare name
 * and root-relative path) so the two walks stay one behaviour.
 *
 * Split out of the recursion so the walk itself carries only the bounds and the descent, and the
 * per-entry rules read as one ordered list rather than as loop-body control flow.
 */
function classifyMediaEntry(
  root: string,
  exclude: readonly string[],
  dir: string,
  ent: Dirent,
): MediaWalkStep {
  const name = String(ent.name);
  if (exclude.includes(name)) return IGNORE_ENTRY;
  const full = join(dir, name);
  if (isExcluded(relative(root, full), exclude)) return IGNORE_ENTRY;
  if (ent.isDirectory()) return { kind: "descend", dir: full };
  if (!ent.isFile()) return IGNORE_ENTRY;
  const dot = name.lastIndexOf(".");
  // Lowercased once: `MEDIA_EXTENSIONS` is a lowercase set and `mediaExtensionModality` folds
  // case itself, so `.MP4` and `.mp4` reach both checks as the same extension.
  const ext = (dot >= 0 ? name.slice(dot) : "").toLowerCase();
  if (!MEDIA_EXTENSIONS.has(ext)) return IGNORE_ENTRY;
  const modality = mediaExtensionModality(ext);
  return modality === undefined ? IGNORE_ENTRY : { kind: "media", file: { path: full, modality } };
}

function walkMediaFilesRecursive(
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  found: FoundMediaFile[],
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
    const step = classifyMediaEntry(root, exclude, dir, ent);
    if (step.kind === "descend") {
      walkMediaFilesRecursive(root, exclude, maxFiles, found, step.dir, depth + 1);
    } else if (step.kind === "media") {
      found.push(step.file);
    }
  }
}

/** Cap per root. A home directory full of photos is otherwise unbounded (spec § 12.4). */
const MEDIA_MAX_FILES_PER_ROOT = 5_000;

/**
 * Indexes each media file under `root` as a BODYLESS item.
 *
 * The body arrives later as a separate derived `nimbus:*_understanding` item (spec § 4) — this row
 * is the artifact's existence and location, and deliberately carries no transcript of its own.
 *
 * Writes through `ctx.upsertItem`, never a raw `Database`: `SyncContext` exposes no handles and
 * static rule D24 enforces that, so a `ctx.db` here fails the structure audit.
 */
export function syncFilesystemMediaForRoot(
  ctx: SyncContext,
  root: string,
  exclude: readonly string[],
  maxFiles: number,
  now: number,
): { upserted: number; bytes: number } {
  const files = collectMediaFiles(root, exclude, maxFiles);
  let upserted = 0;

  for (const file of files) {
    let sizeBytes: number | null = null;
    // Not seeded with `now`: the catch below `continue`s, so nothing downstream can
    // observe a pre-stat value and seeding one only hides a missing assignment.
    let modifiedAt: number;
    try {
      const st = statSync(file.path);
      sizeBytes = st.size;
      modifiedAt = Math.floor(st.mtimeMs);
    } catch {
      // Vanished between walk and stat — simply not indexed this run.
      continue;
    }
    const dot = file.path.lastIndexOf(".");
    const ext = dot >= 0 ? file.path.slice(dot) : "";
    const name = file.path.split(/[\\/]/).pop() ?? file.path;

    ctx.upsertItem({
      service: SERVICE_ID,
      type: file.modality === "av" ? "media_av" : "media_image",
      externalId: file.path,
      title: name.length > 512 ? name.slice(0, 512) : name,
      bodyPreview: "",
      url: null,
      canonicalUrl: null,
      modifiedAt,
      authorId: null,
      metadata: {
        path: file.path,
        sizeBytes,
        mimeType: mimeTypeForMediaExtension(ext),
        mediaKind: file.modality,
      },
      pinned: false,
      syncedAt: now,
    });
    upserted += 1;
  }

  // `bytes` is 0 because no file is READ here — only `stat`ed. Counting file sizes would inflate
  // the connector's reported transfer total with data that never moved.
  return { upserted, bytes: 0 };
}

const BLAME_TIMEOUT_MS = 20_000;
const MAX_BLAME_LINES = 5000;
// Windows CreateProcess caps the command line at 32_767 chars; each "-L a,b" pair
// is ~20 chars. Past this many disjoint ranges, fall back to one full-file blame
// instead of emitting hundreds of -L args. Coalescing usually keeps us far under it.
const MAX_BLAME_RANGES = 64;

export type BlameRange = { from: number; to: number };
type SpawnFn = typeof Bun.spawn;

/** Sort by start and coalesce overlapping/adjacent ranges. */
export function mergeRanges(ranges: readonly BlameRange[]): BlameRange[] {
  const sorted = [...ranges].filter((r) => r.to >= r.from).sort((a, b) => a.from - b.from);
  const out: BlameRange[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last !== undefined && r.from <= last.to + 1) {
      if (r.to > last.to) last.to = r.to;
    } else {
      out.push({ from: r.from, to: r.to });
    }
  }
  return out;
}

/**
 * Blame the given line ranges of one file. Coalesces ranges and, past
 * MAX_BLAME_RANGES disjoint ranges, falls back to one full-file blame so the arg
 * list never approaches the Windows CreateProcess command-line limit. A non-zero
 * exit, spawn failure, or the BLAME_TIMEOUT_MS abort yields no rows (no blame).
 */
export async function gitBlameLinePorcelain(
  root: string,
  relFile: string,
  ranges: readonly BlameRange[],
  spawn: SpawnFn = Bun.spawn,
): Promise<BlameRow[]> {
  if (ranges.length === 0) return [];
  const merged = mergeRanges(ranges);
  const lArgs =
    merged.length > MAX_BLAME_RANGES
      ? []
      : merged.flatMap((r) => ["-L", `${String(r.from)},${String(r.to)}`]);
  const args = ["git", "-C", root, "blame", "--line-porcelain", ...lArgs, "--", relFile];
  try {
    const proc = spawn(args, {
      env: extensionProcessEnv({}),
      stdout: "pipe",
      stderr: "pipe",
      // `syncFilesystemCodeSymbolsForRoot` calls this once per indexed file, up to 120 per root,
      // on EVERY tick — there is no cursor gate. Unhidden, that is ~120 console windows flashing
      // every 10 minutes for as long as the Gateway runs.
      windowsHide: true,
      signal: AbortSignal.timeout(BLAME_TIMEOUT_MS),
    });
    const code = await proc.exited;
    if (code !== 0) return [];
    const out = await new Response(proc.stdout).text();
    return parseBlamePorcelain(out);
  } catch {
    return []; // AbortError (timeout) or spawn failure → no blame for this file
  }
}

/** Run-wide state: the decoded cursor every root reads, and the next-cursor maps each root fills. */
interface FilesystemRunState {
  readonly prev: FsCursorV1;
  readonly nextTips: Record<string, string>;
  readonly nextCodeMtimes: Record<string, CodeMtimeMap>;
  readonly imports: ImportRun;
  readonly now: number;
}

/**
 * One configured root's share of a run, in a fixed order: git commits, package deps, code
 * symbols, imports, then media. A root that is missing or not a directory contributes nothing,
 * and is never walked, so its `code_import` items are never pruned (the prune is per walked root).
 */
async function syncFilesystemRoot(
  ctx: SyncContext,
  rootCfg: NimbusFilesystemRootToml,
  run: FilesystemRunState,
): Promise<{ upserted: number; bytes: number; deleted: number }> {
  const root = rootCfg.path;
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    return { upserted: 0, bytes: 0, deleted: 0 };
  }
  const { prev, now } = run;
  const rk = rootKey(root);
  let upserted = 0;
  let bytes = 0;
  let deleted = 0;

  if (rootCfg.gitAware) {
    const g = await syncFilesystemGitCommits(
      ctx,
      root,
      rk,
      now,
      run.nextTips,
      prev.tips[`git:${root}`],
    );
    upserted += g.upserted;
    bytes += g.bytes;
  }

  if (rootCfg.dependencyGraph) {
    const d = syncFilesystemPackageDeps(ctx, root, rootCfg.exclude, rk, now);
    upserted += d.upserted;
    bytes += d.bytes;
  }

  if (rootCfg.codeIndex) {
    const blame = (relNorm: string, ranges: readonly BlameRange[]) =>
      blameIndexedExcerptRanges(ctx, root, relNorm, ranges);
    const symbolRoot = {
      path: root,
      exclude: rootCfg.exclude,
      rk,
      gitAware: isGitRepo(root),
      blame,
    };
    const c = await syncFilesystemCodeSymbolsForRoot(
      ctx,
      symbolRoot,
      now,
      prev.codeMtimes[rk] ?? {},
    );
    upserted += c.upserted;
    bytes += c.bytes;
    deleted += c.deleted;
    run.nextCodeMtimes[rk] = c.mtimes;
    const i = syncFilesystemImportsForRoot(
      ctx,
      run.imports,
      { path: root, exclude: rootCfg.exclude, rk },
      now,
    );
    upserted += i.upserted;
    bytes += i.bytes;
  }

  if (rootCfg.mediaIndex) {
    const m = syncFilesystemMediaForRoot(ctx, root, rootCfg.exclude, MEDIA_MAX_FILES_PER_ROOT, now);
    upserted += m.upserted;
    bytes += m.bytes;
  }
  return { upserted, bytes, deleted };
}

export type FilesystemV2SyncableOptions = {
  roots: readonly NimbusFilesystemRootToml[];
  /** The import pass's filesystem readers; tests inject failing ones. */
  importReaders?: ImportFsReaders;
};

export function createFilesystemV2Syncable(options: FilesystemV2SyncableOptions): Syncable {
  const initialSyncDepthDays = 30;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      if (options.roots.length === 0) {
        return syncNoopResult(cursor, t0);
      }
      await ctx.rateLimiter.acquire("filesystem");
      const prev = decodeCursor(cursor);
      const nextTips: Record<string, string> = { ...prev.tips };
      // Rebuilt per run rather than copied from `prev`: a root dropped from config, or a file
      // deleted from a root, must leave the cursor instead of accumulating in it forever.
      const nextCodeMtimes: Record<string, CodeMtimeMap> = {};
      let upserted = 0;
      let symbolsDeleted = 0;
      const now = Date.now();
      let bytes = 0;
      const imports = createImportRun(prev.importMtimes, options.importReaders);
      const run: FilesystemRunState = { prev, nextTips, nextCodeMtimes, imports, now };

      for (const rootCfg of options.roots) {
        const r = await syncFilesystemRoot(ctx, rootCfg, run); // NOSONAR S9382: one root at a time - each root's pass spawns git subprocesses (`git log`, a `git blame` per changed file), so concurrent roots would multiply the spawns and interleave the index writes
        upserted += r.upserted;
        bytes += r.bytes;
        symbolsDeleted += r.deleted;
      }
      const itemsDeleted = finishImportRun(ctx, imports) + symbolsDeleted;

      return {
        ...syncPassCursorSuccess(
          t0,
          bytes,
          encodeCursor({ tips: nextTips, codeMtimes: nextCodeMtimes, importMtimes: imports.next }),
          upserted,
        ),
        itemsDeleted,
      };
    },
  };
}
