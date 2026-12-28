/**
 * Pure helpers shared by the Dependabot and Renovate PR parsers (`github-bot-pr-parse.ts`).
 * No I/O. Every scan is an `indexOf` walk or a single-pass test, so a 64 KiB adversarial body
 * costs time linear in its size (no nested quantifiers, no backtracking).
 */
import { isValidRepoId } from "../servicecatalog/repo-file-fetch.ts";

export type BotName = "dependabot" | "renovate";

export interface DependencyBump {
  bot: BotName;
  ecosystem: string | null;
  package: string;
  from: string | null;
  to: string;
  manifest_path: string | null;
  source_repo_url: string | null;
}

export const MAX_BODY_CHARS = 64 * 1024;
export const MAX_TITLE_CHARS = 1000;
export const MAX_BUMPS = 100;
/** Raw candidates examined before de-duplication (keeps the work bounded on a crafted body). */
export const MAX_RAW_BUMPS = 2000;
const MAX_PACKAGE = 214;
const MAX_VERSION = 128;
const MAX_MANIFEST = 256;

/** A raw, unvalidated candidate as a parser found it. */
export interface RawBump {
  package: string;
  from: string | null;
  to: string;
  manifestPath: string | null;
  ecosystem: string | null;
  sourceUrl: string | null;
}

const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** Trim, cap, and drop a value carrying control, format (incl. bidi) or line/paragraph separators. */
export function cleanText(value: string | null | undefined, cap: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  let cut = trimmed.slice(0, cap);
  // Only a cap can split a pair: drop the lone high surrogate it leaves (an input one is screened below).
  if (trimmed.length > cap) {
    // At the last index `codePointAt` has no next unit to pair with, so it is that code unit.
    const last = cut.codePointAt(cut.length - 1) ?? 0;
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  }
  const t = cut.trim();
  if (t === "" || UNSAFE_CHARS.test(t)) return null;
  return t;
}

/** One map shared by both bots: Dependabot ecosystem names and Mend datasources. */
const ECOSYSTEMS: ReadonlyMap<string, string> = new Map([
  ["npm_and_yarn", "npm"],
  ["npm", "npm"],
  ["pip", "pip"],
  ["pypi", "pip"],
  ["go_modules", "gomod"],
  ["go", "gomod"],
  ["github_actions", "github-actions"],
  ["bundler", "bundler"],
  ["rubygems", "bundler"],
  ["cargo", "cargo"],
  ["crate", "cargo"],
  ["maven", "maven"],
  ["gradle", "gradle"],
  ["nuget", "nuget"],
  ["composer", "composer"],
  ["packagist", "composer"],
  ["docker", "docker"],
]);

/** An unmapped (or absent) name is `null`; a raw name is never stored. */
export function normalizeEcosystem(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  return ECOSYSTEMS.get(raw.trim().toLowerCase()) ?? null;
}

const LABEL_ECOSYSTEMS: ReadonlyMap<string, string> = new Map([
  ["javascript", "npm"],
  ["python", "pip"],
  ["go", "gomod"],
  ["github_actions", "github-actions"],
  ["ruby", "bundler"],
  ["rust", "cargo"],
  ["java", "maven"],
  ["docker", "docker"],
]);

export function ecosystemFromLabels(labels: readonly string[]): string | null {
  for (const l of labels) {
    const e = LABEL_ECOSYSTEMS.get(l.trim().toLowerCase());
    if (e !== undefined) return e;
  }
  return null;
}

/**
 * Accept only `https://github.com/<o>/<r>` (or `redirect.github.com`), no port or userinfo, both
 * segments valid repo ids; rebuild the value (path past the repo, `.git`, query, fragment dropped).
 */
export function sourceRepoUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") {
    return null;
  }
  if (u.hostname !== "github.com" && u.hostname !== "redirect.github.com") return null;
  const segs = u.pathname.split("/");
  const owner = segs[1];
  let repo = segs[2];
  if (owner === undefined || repo === undefined) return null;
  if (repo.endsWith(".git")) repo = repo.slice(0, -4);
  if (!isValidRepoId("github", `${owner}/${repo}`)) return null;
  return `https://github.com/${owner}/${repo}`;
}

export function stripTicks(s: string): string {
  return s.replaceAll("`", "").trim();
}

export function firstToken(s: string): string {
  const t = s.trimStart();
  let i = 0;
  while (i < t.length && !/\s/.test(t.charAt(i))) i++;
  return t.slice(0, i);
}

/** Read a Markdown link `[text](url)` at the start of `s`. */
export function readLink(s: string): { text: string; url: string; rest: string } | null {
  if (!s.startsWith("[")) return null;
  const mid = s.indexOf("](");
  if (mid < 0) return null;
  const end = s.indexOf(")", mid);
  if (end < 0) return null;
  return { text: s.slice(1, mid), url: s.slice(mid + 2, end), rest: s.slice(end + 1) };
}

/**
 * A version string, capped. One longer than the cap keeps its head and ends in `…`, so no version comparator
 * can read it: a truncated head (`000…1.0` of `000…1.0junk`) must never pass for a whole, comparable version.
 */
function cleanVersion(value: string | null | undefined): string | null {
  const whole = cleanText(value, Number.MAX_SAFE_INTEGER);
  if (whole === null || whole.length <= MAX_VERSION) return whole;
  const head = cleanText(whole, MAX_VERSION - 1);
  return head === null ? null : `${head}…`;
}

/** Validate, normalize, de-duplicate on (package, from, to) and cap the candidates. */
export function finalizeBumps(bot: BotName, raws: readonly RawBump[]): DependencyBump[] {
  const out: DependencyBump[] = [];
  const seen = new Set<string>();
  for (const r of raws.slice(0, MAX_RAW_BUMPS)) {
    const pkg = cleanText(r.package, MAX_PACKAGE);
    const to = cleanVersion(r.to);
    if (pkg === null || to === null) continue;
    const from = cleanVersion(r.from);
    const key = `${pkg}\u0000${from ?? ""}\u0000${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      bot,
      ecosystem: r.ecosystem,
      package: pkg,
      from,
      to,
      manifest_path: cleanText(r.manifestPath, MAX_MANIFEST),
      source_repo_url: sourceRepoUrl(r.sourceUrl),
    });
    if (out.length >= MAX_BUMPS) break;
  }
  return out;
}
