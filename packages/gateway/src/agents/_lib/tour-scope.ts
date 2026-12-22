// packages/gateway/src/agents/_lib/tour-scope.ts

/**
 * `tour.plan({ root })` — a tour of ONE folder rather than of the first configured root.
 *
 * Pure: every function takes the `node:path` flavour it reasons in (`posix` or `win32`), so the
 * Windows rules are tested on every CI runner. Nothing here touches the disk: `root` is a string
 * compared against roots the owner already configured, and it never becomes an argument a step
 * runs — `why` still joins a CONFIGURED root with an indexed file, and `owners` still returns a
 * path the ownership pass wrote.
 */
import type { posix } from "node:path";

/** `posix` and `win32` share this shape; the parameter decides which rules apply. */
export type PathApi = typeof posix;

export const TOUR_ROOT_NOT_CONFIGURED = "ERR_TOUR_ROOT_NOT_CONFIGURED";

/** A configured root kept by the scope; `under` (root-relative, `/`-separated, as the indexer
 * stores `$.file`) is present only when the requested folder lies strictly inside it. */
export interface ScopedRoot {
  readonly root: string;
  readonly under?: string;
}

export interface TourScope {
  /** The requested folder, resolved — echoed back as `TourPlan.root`. */
  readonly root: string;
  /** The configured `[[filesystem.roots]]` the `why` step may draw from, most specific first. */
  readonly whyRoots: readonly ScopedRoot[];
  /** Whether a path the ownership pass wrote lies in the requested folder (or equals it). */
  readonly within: (absPath: string) => boolean;
  /** win32: compare indexed file paths ASCII case-insensitively. */
  readonly caseFold?: boolean;
}

export class TourRootInvalidError extends Error {
  constructor() {
    super("tour.plan: root must be an absolute path");
    this.name = "TourRootInvalidError";
  }
}

const MAX_ROOT_LENGTH = 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_RE = /^\\\\[^\\?.]/;
const WIN_LONG_PREFIX = "\\\\?\\";

/**
 * `undefined` means unscoped. Anything else must be an absolute path: on win32 a drive path or a
 * UNC path — `path.win32.isAbsolute` also admits `\repo` and `/repo`, which `resolve` would bind
 * to the Gateway process's current drive, a folder the caller never named. The extended-length
 * `\\?\` prefix is stripped first, as `canonicalizeRootPath` strips it for registered roots.
 */
export function parseTourRoot(raw: unknown, p: PathApi): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_ROOT_LENGTH) {
    throw new TourRootInvalidError();
  }
  if (CONTROL_RE.test(raw)) throw new TourRootInvalidError();
  if (p.sep === "\\") {
    const s = raw.startsWith(WIN_LONG_PREFIX) ? raw.slice(WIN_LONG_PREFIX.length) : raw;
    if (!WIN_DRIVE_RE.test(s) && !WIN_UNC_RE.test(s)) throw new TourRootInvalidError();
    return p.resolve(s);
  }
  if (!p.isAbsolute(raw)) throw new TourRootInvalidError();
  return p.resolve(raw);
}

/**
 * `child` equals `parent` or lies inside it. `win32.relative` already compares case-insensitively.
 * A child literally named `..foo` is inside; only `..` itself or a `../` step leaves.
 */
export function isWithin(parent: string, child: string, p: PathApi): boolean {
  const rel = p.relative(parent, child);
  if (rel === "") return true;
  if (p.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${p.sep}`);
}

/**
 * The configured roots a requested folder `r` touches: a root containing `r` is narrowed to it
 * (`under`), a root inside `r` (a parent folder was opened) is kept whole, any other is dropped.
 * Most specific root first, so nested roots pick the one closest to the folder.
 */
export function scopeRoots(
  configured: readonly string[],
  r: string,
  p: PathApi,
): readonly ScopedRoot[] {
  const out: ScopedRoot[] = [];
  for (const root of configured) {
    if (isWithin(root, r, p)) {
      const rel = p.relative(root, r);
      out.push(rel === "" ? { root } : { root, under: rel.split(p.sep).join("/") });
    } else if (isWithin(r, root, p)) {
      out.push({ root });
    }
  }
  return out.sort((a, b) => b.root.length - a.root.length);
}
