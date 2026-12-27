/**
 * Search by file name under the owner's folders (B2 step 1). Reads folder listings only, never a
 * file's contents, follows no link below a folder, and sends nothing anywhere: the caller writes the
 * answer itself, so no found name reaches a model.
 */
import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { isSameOrInside, pathKey } from "../util/path-overlap.ts";
import { compileNamePattern } from "./name-pattern.ts";
import { createSearchStop, type SearchStop, STOPPED } from "./search-stop.ts";

export type SearchRoot = { readonly path: string; readonly exclude: readonly string[] };

export type NameSearchLimit = "results" | "entries" | "time" | "depth";

export type NameSearchLimits = {
  readonly results: number;
  readonly entries: number;
  readonly millis: number;
  readonly depth: number;
};

export const NAME_SEARCH_LIMITS: NameSearchLimits = {
  results: 100,
  entries: 200_000,
  millis: 5_000,
  depth: 40,
};

export type FoundFile = { readonly path: string; readonly modifiedAt: number };

export type NameSearchOutcome =
  | {
      readonly kind: "searched";
      /** Newest first. */
      readonly files: readonly FoundFile[];
      /** The limits this search reached, so the answer can say so. */
      readonly limits: readonly NameSearchLimit[];
    }
  | { readonly kind: "no_roots" }
  | { readonly kind: "outside"; readonly folders: readonly string[] };

export type NameSearchRequest = {
  readonly roots: readonly SearchRoot[];
  readonly pattern: string;
  /** A folder the question named; it must be inside one of the roots. */
  readonly under?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly limits?: NameSearchLimits | undefined;
  readonly now?: (() => number) | undefined;
  /** Whose path rules apply. Default: this machine's. */
  readonly platform?: NodeJS.Platform | undefined;
  readonly realPath?: ((path: string) => Promise<string>) | undefined;
};

/** The machine a search runs on: its path rules, and how a real path is read. */
type Host = {
  readonly platform: NodeJS.Platform;
  readonly realPath: (path: string) => Promise<string>;
};

type PresentRoot = SearchRoot & { readonly real: string };

/** Where one walk begins: a folder of `root`, by its real path and its path below the root. */
type Start = { readonly root: PresentRoot; readonly dir: string; readonly rel: string };

type Folder = { readonly dir: string; readonly rel: string; readonly depth: number };

type Walk = {
  readonly matches: (relPath: string, name: string) => boolean;
  readonly limits: NameSearchLimits;
  readonly stop: SearchStop;
  readonly host: Host;
  readonly files: FoundFile[];
  readonly reached: Set<NameSearchLimit>;
  /** Real paths already listed: two roots may overlap. */
  readonly seen: Set<string>;
  entries: number;
  done: boolean;
};

async function realPathOf(host: Host, path: string): Promise<string | undefined> {
  try {
    const real = await host.realPath(path);
    return real.startsWith("\\\\?\\") ? real.slice(4) : real;
  } catch {
    return undefined;
  }
}

async function presentRoots(host: Host, roots: readonly SearchRoot[]): Promise<PresentRoot[]> {
  const found = await Promise.all(
    roots.map(async (r) => ({ ...r, real: await realPathOf(host, r.path) })),
  );
  return found.filter((r): r is PresentRoot => r.real !== undefined);
}

function expandHome(path: string): string {
  if (path !== "~" && !path.startsWith("~/") && !path.startsWith("~\\")) return path;
  return join(homedir(), path.slice(2));
}

/**
 * The real folder `candidate` names inside `root`, or `undefined`. Checked by name first, so a path
 * outside every folder is never touched, then by real path, so a link cannot lead out.
 */
async function startInside(
  host: Host,
  candidate: string,
  root: PresentRoot,
): Promise<Start | undefined> {
  const inside = (p: string, outer: string): boolean => isSameOrInside(host.platform, p, outer);
  if (!inside(candidate, root.path) && !inside(candidate, root.real)) return undefined;
  const dir = await realPathOf(host, candidate);
  if (dir === undefined || !inside(dir, root.real)) return undefined;
  return { root, dir, rel: relative(root.real, dir).replaceAll("\\", "/") };
}

async function startsFor(
  host: Host,
  roots: readonly PresentRoot[],
  under: string | undefined,
): Promise<Start[]> {
  if (under === undefined) return roots.map((root) => ({ root, dir: root.real, rel: "" }));
  const named = expandHome(under.trim());
  const starts: Start[] = [];
  for (const root of roots) {
    const candidate = isAbsolute(named) ? resolve(named) : resolve(root.path, named);
    const start = await startInside(host, candidate, root);
    if (start !== undefined) starts.push(start);
  }
  return starts;
}

function reach(walk: Walk, limit: NameSearchLimit): void {
  walk.reached.add(limit);
  walk.done = true;
}

/** True when the walk must end now: the caller stopped it, or time ran out. */
function halted(walk: Walk): boolean {
  if (walk.done) return true;
  if (walk.stop.aborted()) walk.done = true;
  else if (walk.stop.expired()) reach(walk, "time");
  return walk.done;
}

async function listFolder(walk: Walk, dir: string): Promise<readonly Dirent[]> {
  try {
    const entries = await walk.stop.race(readdir(dir, { withFileTypes: true }));
    return entries === STOPPED ? [] : entries;
  } catch {
    return []; // unreadable or gone: the rest is still searched
  }
}

async function takeFile(walk: Walk, full: string, shown: string): Promise<void> {
  const key = pathKey(walk.host.platform, full);
  if (walk.seen.has(key)) return;
  walk.seen.add(key);
  if (walk.files.length >= walk.limits.results) {
    reach(walk, "results");
    return;
  }
  try {
    const info = await walk.stop.race(stat(full));
    if (info !== STOPPED) walk.files.push({ path: shown, modifiedAt: info.mtimeMs });
  } catch {
    // vanished since it was listed
  }
}

async function visitEntry(
  walk: Walk,
  root: PresentRoot,
  folder: Folder,
  entry: Dirent,
  queue: Folder[],
): Promise<void> {
  walk.entries += 1;
  if (walk.entries > walk.limits.entries) {
    reach(walk, "entries");
    return;
  }
  const name = String(entry.name);
  if (entry.isSymbolicLink() || root.exclude.includes(name)) return;
  const rel = folder.rel === "" ? name : `${folder.rel}/${name}`;
  const full = join(folder.dir, name);
  if (entry.isDirectory()) {
    if (folder.depth + 1 >= walk.limits.depth) walk.reached.add("depth");
    else queue.push({ dir: full, rel, depth: folder.depth + 1 });
  } else if (entry.isFile() && walk.matches(rel, name)) {
    await takeFile(walk, full, join(root.path, rel));
  }
}

/** Breadth first, so a limit keeps what is nearest the folder. */
async function walkFrom(walk: Walk, start: Start): Promise<void> {
  const { root } = start;
  if (start.rel.split("/").some((part) => root.exclude.includes(part))) return;
  const depth = start.rel === "" ? 0 : start.rel.split("/").length;
  const queue: Folder[] = [{ dir: start.dir, rel: start.rel, depth }];
  for (let next = 0; next < queue.length && !halted(walk); next++) {
    const folder = queue[next] as Folder;
    for (const entry of await listFolder(walk, folder.dir)) {
      if (halted(walk)) return;
      await visitEntry(walk, root, folder, entry, queue);
    }
  }
}

export async function searchFileNames(req: NameSearchRequest): Promise<NameSearchOutcome> {
  if (req.roots.length === 0) return { kind: "no_roots" };
  const limits = req.limits ?? NAME_SEARCH_LIMITS;
  const host = { platform: req.platform ?? process.platform, realPath: req.realPath ?? realpath };
  const stop = createSearchStop(limits.millis, req.signal, req.now);
  // A folder on a drive that does not answer stalls here, before the walk: not "outside", but cut short.
  const cutShort = (): NameSearchOutcome => {
    return { kind: "searched", files: [], limits: stop.aborted() ? [] : ["time"] };
  };
  try {
    if (stop.aborted()) return cutShort();
    const starts = await stop.race(
      presentRoots(host, req.roots).then((roots) => startsFor(host, roots, req.under)),
    );
    if (starts === STOPPED) return cutShort();
    if (req.under !== undefined && starts.length === 0) {
      return { kind: "outside", folders: req.roots.map((r) => r.path) };
    }
    const walk: Walk = {
      matches: compileNamePattern(req.pattern),
      limits,
      stop,
      host,
      files: [],
      reached: new Set(),
      seen: new Set(),
      entries: 0,
      done: false,
    };
    for (const start of starts) await walkFrom(walk, start);
    halted(walk); // a time limit that cut the last listing short is still said
    return {
      kind: "searched",
      files: walk.files.toSorted((a, b) => b.modifiedAt - a.modifiedAt),
      limits: [...walk.reached],
    };
  } finally {
    stop.dispose();
  }
}
