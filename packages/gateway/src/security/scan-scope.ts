// A secret scan scoped to a folder: the root is validated and normalised, then each indexed code item
// is kept only when its file (`metadata.repoRoot` + `metadata.file`) lies inside it. The scope only
// filters the index — no file is read — so a root outside every configured root simply matches nothing.
import type { posix } from "node:path";

/** The `node:path` surface the scope uses (`path.posix` or `path.win32`). */
export type PathApi = typeof posix;

/** Only the filesystem connector indexes files with a `repoRoot` and a `file`. */
export const SCOPED_SERVICE = "filesystem";

export class ScanRootInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanRootInvalidError";
  }
}

const MAX_ROOT_CHARS = 1_024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;
const WIN_DRIVE = /^[A-Za-z]:[\\/]/;
const WIN_UNC = /^\\\\[^\\?.][^\\]*\\[^\\]+/;

/** The validated, normalised root, or `ScanRootInvalidError`. */
export function parseScanRoot(raw: unknown, p: PathApi): string {
  if (typeof raw !== "string" || raw === "")
    throw new ScanRootInvalidError("root must be a non-empty string");
  if (raw.length > MAX_ROOT_CHARS)
    throw new ScanRootInvalidError(`root is longer than ${String(MAX_ROOT_CHARS)} characters`);
  if (CONTROL.test(raw)) throw new ScanRootInvalidError("root contains a control character");
  let s = raw;
  if (p.sep === "\\") {
    if (s.startsWith("\\\\?\\")) s = s.slice(4);
    if (!WIN_DRIVE.test(s) && !WIN_UNC.test(s)) {
      throw new ScanRootInvalidError("root must be an absolute drive or UNC path");
    }
  } else if (!p.isAbsolute(s)) {
    throw new ScanRootInvalidError("root must be an absolute path");
  }
  const resolved = p.resolve(s);
  const root = p.parse(resolved).root;
  return resolved.length > root.length && resolved.endsWith(p.sep)
    ? resolved.slice(0, -1)
    : resolved;
}

export interface ScanScope {
  readonly root: string;
  /** Whether an item of `service` with this `metadata` JSON lies inside the root. */
  contains(service: string, metadata: string | null): boolean;
}

export function scanScopeFor(root: string, p: PathApi): ScanScope {
  const fold = p.sep === "\\" ? (s: string) => s.toLowerCase() : (s: string) => s;
  const foldedRoot = fold(root);
  return {
    root,
    contains(service, metadata) {
      if (service !== SCOPED_SERVICE || metadata === null) return false;
      let meta: unknown;
      try {
        meta = JSON.parse(metadata);
      } catch {
        return false;
      }
      if (meta === null || typeof meta !== "object") return false;
      const repoRoot = (meta as Record<string, unknown>)["repoRoot"];
      const file = (meta as Record<string, unknown>)["file"];
      if (typeof repoRoot !== "string" || typeof file !== "string" || file === "") return false;
      if (p.isAbsolute(file)) return false;
      const repo = p.resolve(repoRoot);
      const abs = p.resolve(repo, file);
      const inRepo = p.relative(fold(repo), fold(abs));
      if (inRepo.startsWith("..") && (inRepo === ".." || inRepo.startsWith(`..${p.sep}`)))
        return false;
      if (p.isAbsolute(inRepo)) return false;
      const rel = p.relative(foldedRoot, fold(abs));
      if (rel === "") return true;
      if (p.isAbsolute(rel)) return false;
      return !(rel === ".." || rel.startsWith(`..${p.sep}`));
    },
  };
}
