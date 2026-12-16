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
    (c) => String.raw`\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/**
 * Problems found in the config text being parsed. They are written to stderr (the channel the
 * loader's other per-entry config problems use) once per distinct text, not on every load, because
 * the sync reads this section every tick.
 */
let pending: string[] = [];
let lastWarnedText: string | null = null;

function warn(message: string): void {
  pending.push(message);
}

function flushWarnings(raw: string): void {
  const messages = pending;
  pending = [];
  if (messages.length === 0 || raw === lastWarnedText) return;
  lastWarnedText = raw;
  for (const m of messages) process.stderr.write(`nimbus: ${m}\n`);
}

/** Test-only: forget which config text was last warned about. */
export function resetGithubTomlWarningsForTests(): void {
  lastWarnedText = null;
  pending = [];
}

const KEY_LINE = /^[A-Za-z0-9_."'-]+\s*=/;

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
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = stripComment(line).trim();
    if (trimmed === "" || hasUnterminatedString(line)) {
      i += 1;
      continue;
    }
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[github]";
      i += 1;
      continue;
    }
    if (!inSection) {
      i += 1;
      continue;
    }
    i = applySectionEntry(lines, i, trimmed, out) + 1;
  }
  return out;
}

/** One `key = value` line of the section; returns the index of the last line it read. */
function applySectionEntry(
  lines: readonly string[],
  i: number,
  trimmed: string,
  out: NimbusGithubToml,
): number {
  const kv = splitKeyValue(trimmed);
  if (kv === undefined) return i;
  if (kv.key !== "watch_repos") {
    if (!KNOWN_KEYS.has(kv.key)) warn(`[github] has no key '${shown(kv.key)}'; ignored.`);
    return i;
  }
  const joined = joinOpenArray(lines, i, kv.valRaw);
  if (joined.valRaw.startsWith("[") && !joined.valRaw.endsWith("]")) {
    warn("[github] watch_repos is an unterminated array; ignored.");
    return joined.last;
  }
  applyWatchRepos(joined.valRaw.trim(), out);
  return joined.last;
}

/** A value that opens `[` without closing it, joined with the following lines up to the one ending in `]`. */
function joinOpenArray(
  lines: readonly string[],
  first: number,
  valRaw: string,
): { valRaw: string; last: number } {
  let joined = valRaw;
  let last = first;
  while (joined.startsWith("[") && !joined.endsWith("]") && last + 1 < lines.length) {
    const next = stripComment(lines[last + 1] ?? "").trim();
    // An array left open runs into the next key or table header: stop there, leave that line to the scan.
    if (isTableHeader(next) || KEY_LINE.test(next)) break;
    last++;
    joined += ` ${next}`;
  }
  return { valRaw: joined, last };
}

export function parseNimbusGithubToml(raw: string): NimbusGithubToml {
  pending = [];
  const out = parseNimbusTomlGithubSection(raw);
  flushWarnings(raw);
  return out;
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
