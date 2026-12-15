// `[github] watch_repos`: repositories the GitHub sync watches for dependency-bot PRs, besides the
// ones declared services and the Backstage catalog name. The ids apply to the one GitHub host the
// Vault names (github.com or GHES); nothing in config names a host.

import { isValidRepoId } from "../../servicecatalog/repo-file-fetch.ts";
import {
  hasUnterminatedString,
  isTableHeader,
  parseStringArray,
  splitKeyValue,
  stripComment,
} from "../toml-primitives.ts";
import { loadTomlSection, loadTomlSectionFromConfig } from "./shared.ts";

export type NimbusGithubToml = {
  /** `owner/repo` ids, in file order, de-duplicated case-insensitively. */
  watchRepos: string[];
};

export const DEFAULT_NIMBUS_GITHUB_TOML: NimbusGithubToml = { watchRepos: [] };

const KNOWN_KEYS: ReadonlySet<string> = new Set(["watch_repos"]);
const GITHUB_PREFIX = "github:";

/** A refused value printed back to the terminal: control and format characters shown as \\u{XXXX}, never raw. */
function shown(text: string): string {
  return text.replaceAll(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/** Reports on stderr, the channel the loader's other per-entry config problems use. Never throws. */
function warn(message: string): void {
  process.stderr.write(`nimbus: ${message}\n`);
}

/** `owner/repo` or `github:owner/repo` to the bare id, or null for anything else. */
function normalizeWatchRepo(entry: string): string | null {
  const t = entry.trim();
  const id = t.startsWith(GITHUB_PREFIX) ? t.slice(GITHUB_PREFIX.length) : t;
  return isValidRepoId("github", id) ? id : null;
}

function applyWatchRepos(valRaw: string, out: NimbusGithubToml): void {
  let entries: string[];
  try {
    entries = parseStringArray(valRaw);
  } catch (e) {
    warn(
      `[github] watch_repos is not an array of strings (${shown(e instanceof Error ? e.message : String(e))}); ignored.`,
    );
    return;
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const id = normalizeWatchRepo(entry);
    if (id === null) {
      warn(
        `[github] watch_repos: '${shown(entry)}' is not owner/repo or github:owner/repo; entry ignored.`,
      );
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.watchRepos.push(id);
  }
}

/**
 * The `[github]` section. The shared section helpers read single-line values only, so this scans
 * the lines itself: a value that opens `[` without closing it continues on the next lines up to
 * the one that ends in `]`.
 */
function parseNimbusTomlGithubSection(source: string): NimbusGithubToml {
  const out: NimbusGithubToml = { watchRepos: [] };
  const lines = source.split(/\r?\n/);
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = stripComment(line).trim();
    if (trimmed === "" || hasUnterminatedString(line)) continue;
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[github]";
      continue;
    }
    if (!inSection) continue;
    const kv = splitKeyValue(trimmed);
    if (kv === undefined) continue;
    let valRaw = kv.valRaw;
    if (kv.key === "watch_repos") {
      while (valRaw.startsWith("[") && !valRaw.endsWith("]") && i + 1 < lines.length) {
        i++;
        valRaw += ` ${stripComment(lines[i] ?? "").trim()}`;
      }
    }
    if (kv.key === "watch_repos") applyWatchRepos(valRaw.trim(), out);
    else if (!KNOWN_KEYS.has(kv.key)) {
      warn(`[github] has no key '${shown(kv.key)}'; ignored.`);
    }
  }
  return out;
}

export function parseNimbusGithubToml(raw: string): NimbusGithubToml {
  return parseNimbusTomlGithubSection(raw);
}

export function loadNimbusGithubFromPath(tomlPath: string): NimbusGithubToml {
  return loadTomlSection(tomlPath, DEFAULT_NIMBUS_GITHUB_TOML, parseNimbusGithubToml);
}

export function loadNimbusGithubFromConfigDir(configDir: string): NimbusGithubToml {
  return loadTomlSectionFromConfig(
    configDir,
    "github",
    DEFAULT_NIMBUS_GITHUB_TOML,
    parseNimbusGithubToml,
  );
}
