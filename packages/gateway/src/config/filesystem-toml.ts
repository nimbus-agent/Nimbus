import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { errorText } from "../util/error-text.ts";
import { layeredConfigText, layerReadError, sectionFallbackSink } from "./layered-config.ts";
import { parseBool, parseIntDec, parseString, stripComment } from "./toml-primitives.ts";

export type NimbusFilesystemRootToml = {
  path: string;
  gitAware: boolean;
  codeIndex: boolean;
  /** Records the dependencies in the first 80 `package.json` files of the root; more give a warning. */
  dependencyGraph: boolean;
  mediaIndex: boolean;
  exclude: string[];
  /** The most code files the symbol and import passes index in this root; absent = 2,000. */
  codeMaxFiles?: number;
};

/** The highest `code_max_files`; a larger number is lowered to it. */
export const CODE_MAX_FILES_LIMIT = 5_000;

function applyOptionalBool(valRaw: string, set: (b: boolean) => void): void {
  const b = parseBool(valRaw);
  if (b !== undefined) {
    set(b);
  }
}

function expandPath(p: string): string {
  const t = p.trim();
  if (t === "" || t === "~" || t.startsWith("~/")) {
    const rest = t === "~" || t === "~/" ? "" : t.slice(2);
    return resolve(join(homedir(), rest));
  }
  return resolve(t);
}

function defaultRoot(): NimbusFilesystemRootToml {
  return {
    path: "",
    gitAware: true,
    codeIndex: false,
    dependencyGraph: true,
    mediaIndex: false,
    exclude: ["node_modules", ".git", "dist", "target", "build", ".next"],
  };
}

function parseExcludeList(raw: string): string[] {
  return parseString(raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** Ends the block being read, if there is one; a block that names no path is left out. */
function pushExpandedRoot(
  cur: NimbusFilesystemRootToml | undefined,
  roots: NimbusFilesystemRootToml[],
): void {
  if (cur !== undefined && cur.path.trim() !== "") {
    roots.push({
      ...cur,
      path: expandPath(cur.path),
    });
  }
}

function applyFilesystemRootKey(cur: NimbusFilesystemRootToml, key: string, valRaw: string): void {
  switch (key) {
    case "path":
      cur.path = parseString(valRaw);
      break;
    case "git_aware": {
      applyOptionalBool(valRaw, (b) => {
        cur.gitAware = b;
      });
      break;
    }
    case "code_index": {
      applyOptionalBool(valRaw, (b) => {
        cur.codeIndex = b;
      });
      break;
    }
    case "code_max_files": {
      // Below 1 or not a number: the key is ignored and the default stands.
      const n = parseIntDec(valRaw);
      if (n !== undefined && n >= 1) cur.codeMaxFiles = Math.min(n, CODE_MAX_FILES_LIMIT);
      break;
    }
    case "media_index": {
      applyOptionalBool(valRaw, (b) => {
        cur.mediaIndex = b;
      });
      break;
    }
    case "dependency_graph": {
      applyOptionalBool(valRaw, (b) => {
        cur.dependencyGraph = b;
      });
      break;
    }
    case "exclude":
      cur.exclude = parseExcludeList(valRaw);
      break;
    default:
      break;
  }
}

export function parseNimbusTomlFilesystemRoots(source: string): NimbusFilesystemRootToml[] {
  const lines = source.split(/\r?\n/);
  const roots: NimbusFilesystemRootToml[] = [];
  let cur: NimbusFilesystemRootToml | undefined;

  for (const line of lines) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") {
      continue;
    }
    if (trimmed === "[[filesystem.roots]]") {
      pushExpandedRoot(cur, roots);
      cur = defaultRoot();
      continue;
    }
    if (trimmed.startsWith("[")) {
      // Any other table ends the block: its keys are not the folder's.
      pushExpandedRoot(cur, roots);
      cur = undefined;
      continue;
    }
    if (cur === undefined) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const valRaw = trimmed.slice(eq + 1).trim();
    applyFilesystemRootKey(cur, key, valRaw);
  }
  pushExpandedRoot(cur, roots);
  return roots;
}

export function loadNimbusFilesystemRootsFromConfigDir(
  configDir: string,
): NimbusFilesystemRootToml[] {
  return loadNimbusFilesystemRootsChecked(configDir).roots;
}

/**
 * {@link loadNimbusFilesystemRootsFromConfigDir} with the reason it fell back to no roots, so a caller
 * that deletes on absence (the Trivy pass) can tell "no roots configured" from "the config could
 * not be read". The fallback is still reported to the section sink.
 */
export function loadNimbusFilesystemRootsChecked(configDir: string): {
  readonly roots: NimbusFilesystemRootToml[];
  readonly error?: string;
} {
  // Roots replace whole per layer, so an unreadable profile file would otherwise index the BASE
  // file's roots in its place. Index nothing until every layer is readable.
  const readError = layerReadError(configDir);
  if (readError !== undefined) {
    sectionFallbackSink(configDir, "filesystem.roots")(readError);
    return { roots: [], error: readError };
  }
  const raw = layeredConfigText(configDir);
  if (raw === null) {
    return { roots: [] };
  }
  try {
    return { roots: parseNimbusTomlFilesystemRoots(raw) };
  } catch (err) {
    const message = errorText(err);
    sectionFallbackSink(configDir, "filesystem.roots")(message);
    return { roots: [], error: message };
  }
}
