// Phase 8 S1b: CODEOWNERS parsing and matching (GitHub and GitLab semantics). Pure.
//
// Matching follows each forge's documented rules: gitignore-style patterns, the LAST matching rule
// wins, a rule with no owners leaves the path unowned, and a backslash escapes a space. A pattern with
// a slash at its start or in its middle is anchored at the repository root; one without (or with only
// a trailing slash) matches at any depth; a trailing slash matches a directory and everything beneath
// it; a pattern matching a directory also owns what is beneath it, except one ending in `/*`, which
// matches direct children only (GitHub: `docs/*` does not own `docs/build-app/x`).
//
// GitLab differs (docs.gitlab.com/user/project/codeowners/reference): `[Section]` headers, whose rules
// without owners take the section's default owners, with the last match of each section combined
// across sections; `!pattern` excludes a path in its section for good; a path without a leading `/`
// matches at any depth (`internal/README.md` is `**/internal/README.md`); a terminal `/**` matches one
// level, like `/*`. GitHub supports none of these and skips lines it cannot parse, so a GitHub
// `[Section]`, `!pattern` or escaped `\#` line is skipped.
//
// The matcher walks segments (by code point) with a set of reachable positions; no regex is built
// from a pattern, so a hostile pattern costs at most pattern x path work.

import type { RepoFileRow } from "./repo-file-store.ts";

export type CodeownersProvider = "github" | "gitlab";

export type CodeownersRule = {
  /** The pattern as written (an escaped space unescaped, a GitLab `!` removed). */
  readonly pattern: string;
  readonly owners: readonly string[];
  readonly line: number;
  /** GitLab section, lower-cased; `""` before any section (and always on GitHub). */
  readonly section: string;
  /** GitLab `!pattern`: the path is excluded from its section. */
  readonly exclude?: boolean;
  /** The pattern in the GitHub (gitignore) form the matcher evaluates, when it differs. */
  readonly glob?: string;
  /** GitLab, no trailing slash: the pattern names that path only, never what is beneath it. */
  readonly exact?: boolean;
};

const MAX_RULES = 5_000;
const MAX_PATTERN = 512;
const BACKSLASH = "\\";

/** Strips a comment: a `#` at the start of the line or after whitespace (an escaped `\#` stays). */
function stripComment(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === BACKSLASH && line[i + 1] === "#") {
      out += `${BACKSLASH}#`;
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] as string))) break;
    out += ch;
  }
  return out;
}

/** Splits on whitespace not escaped by a backslash; an escaped space stays inside the token. */
function tokens(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === BACKSLASH && (line[i + 1] === " " || line[i + 1] === "#")) {
      cur += line[i + 1] as string;
      i++;
    } else if (/\s/.test(ch)) {
      if (cur !== "") out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur !== "") out.push(cur);
  return out;
}

/** An owner is `@user`, `@group/sub`, `@@role` or an e-mail; any other word is ignored, as the forges do. */
function isOwnerToken(t: string): boolean {
  return t.startsWith("@") || /^[^@\s]+@[^@\s]+$/.test(t);
}

// A GitLab section header: `[Name]`, `^[Name]` (optional), `[Name][2]` (approvals), default owners after.
const SECTION_HEADER = /^\^?\[([^\]]+)\](?:\[\d+\])?\s*(.*)$/;

/** GitLab's pattern in the gitignore form: unanchored paths at any depth, a terminal `/**` one level. */
function gitlabGlob(pattern: string): string | undefined {
  let g = pattern;
  if (g.endsWith("/**")) g = `${g.slice(0, -3)}/*`;
  const body = g.endsWith("/") ? g.slice(0, -1) : g;
  if (!g.startsWith("/") && body.includes("/") && !g.startsWith("**/")) g = `**/${g}`;
  return g === pattern ? undefined : g;
}

/** GitHub rejects these lines (and skips them): a section header, a negation, an escaped `#`. */
function githubUnsupported(raw: string): boolean {
  return SECTION_HEADER.test(raw) || raw.startsWith("!") || raw.startsWith(`${BACKSLASH}#`);
}

export function parseCodeowners(
  text: string,
  provider: CodeownersProvider,
): { rules: CodeownersRule[]; skipped: number } {
  const rules: CodeownersRule[] = [];
  let skipped = 0;
  let section = "";
  let defaults: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = stripComment(lines[n] as string).trim();
    if (raw === "") continue;
    if (provider === "github" && githubUnsupported(raw)) {
      skipped++;
      continue;
    }
    const header = provider === "gitlab" ? SECTION_HEADER.exec(raw) : null;
    if (header !== null) {
      section = (header[1] as string).trim().toLowerCase();
      defaults = tokens(header[2] ?? "").filter(isOwnerToken);
      continue;
    }
    const [first, ...owners] = tokens(raw);
    const exclude = provider === "gitlab" && first?.startsWith("!") === true;
    const pattern = exclude ? first?.slice(1) : first;
    if (
      pattern === undefined ||
      pattern === "" ||
      pattern.length > MAX_PATTERN ||
      rules.length >= MAX_RULES
    ) {
      skipped++;
      continue;
    }
    const glob = provider === "gitlab" ? gitlabGlob(pattern) : undefined;
    const valid = owners.filter(isOwnerToken);
    rules.push({
      pattern,
      owners: exclude ? [] : owners.length === 0 && section !== "" ? defaults : valid,
      line: n + 1,
      section,
      ...(exclude ? { exclude: true } : {}),
      ...(glob === undefined ? {} : { glob }),
      ...(provider === "gitlab" && !pattern.endsWith("/") ? { exact: true } : {}),
    });
  }
  return { rules, skipped };
}

/** After a `*`: every position from the smallest reachable one on, expanded once, not once per position. */
function starStep(reach: ReadonlySet<number>, length: number): Set<number> {
  const next = new Set<number>();
  for (let k = Math.min(...reach); k <= length; k++) next.add(k);
  return next;
}

/** After a literal character or `?`: the positions one past a match. */
function charStep(reach: ReadonlySet<number>, seg: readonly string[], ch: string): Set<number> {
  const next = new Set<number>();
  for (const j of reach) {
    if (j < seg.length && (ch === "?" || seg[j] === ch)) next.add(j + 1);
  }
  return next;
}

/** `*` (any run inside a segment) and `?` (one character) against one path segment, by code point. */
function globSegment(pattern: string, segment: string): boolean {
  const seg = Array.from(segment);
  let reach = new Set<number>([0]);
  let prev = "";
  for (const ch of pattern) {
    // A run of `*` matches exactly what one `*` does; the extra ones are skipped, not expanded.
    if (ch === "*" && prev === "*") continue;
    prev = ch;
    reach = ch === "*" ? starStep(reach, seg.length) : charStep(reach, seg, ch);
    if (reach.size === 0) return false;
  }
  return reach.has(seg.length);
}

/** Path-segment prefix lengths an anchored pattern can consume (`**` = zero or more segments). */
function anchoredReach(pat: readonly string[], segs: readonly string[]): Set<number> {
  let reach = new Set<number>([0]);
  for (const ps of pat) {
    const next = new Set<number>();
    if (ps === "**") {
      // Zero or more segments from the smallest reachable position, expanded once.
      for (let k = Math.min(...reach); k <= segs.length; k++) next.add(k);
    } else {
      for (const j of reach) {
        if (j < segs.length && globSegment(ps, segs[j] as string)) next.add(j + 1);
      }
    }
    reach = next;
    if (reach.size === 0) break;
  }
  return reach;
}

function matches(pattern: string, path: string, exact = false): boolean {
  let p = pattern;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  if (p === "") return false;
  const segs = path.split("/");
  if (!anchored) {
    // One segment, any depth: the file itself, or a directory above it.
    for (let i = 0; i < segs.length; i++) {
      const last = i === segs.length - 1;
      if (exact && !last) continue;
      if (globSegment(p, segs[i] as string) && (!dirOnly || !last)) return true;
    }
    return false;
  }
  const pat = p.split("/");
  // `/docs/*` owns direct children only; `/docs/*/` names directories, so it owns what is beneath them.
  const childrenOnly = !dirOnly && pat[pat.length - 1] === "*";
  for (const k of anchoredReach(pat, segs)) {
    if (k === segs.length && !dirOnly) return true;
    if (k > 0 && k < segs.length && !childrenOnly && !exact) return true;
  }
  return false;
}

/**
 * The owners of `path`: in each section the LAST matching rule decides, and the sections' owners are
 * combined in the order the sections first appear (GitHub has one section, so this is plain
 * last-match-wins). A GitLab exclusion that matches leaves the path unowned in its section whatever
 * comes after it. `undefined` when no rule in any section matches; `[]` when the matches leave the
 * path unowned.
 */
export function ownersForPath(
  rules: readonly CodeownersRule[],
  path: string,
): readonly string[] | undefined {
  return ownersForPathWithLines(rules, path)?.owners;
}

/**
 * `ownersForPath` with the deciding rule's line for each section that matched, in section order, and
 * whether that section contributed owners (an exclusion, or a rule with no owners, did not).
 */
export function ownersForPathWithLines(
  rules: readonly CodeownersRule[],
  path: string,
):
  | {
      readonly owners: readonly string[];
      readonly lines: readonly number[];
      readonly contributed: readonly boolean[];
    }
  | undefined {
  const order: string[] = [];
  for (const r of rules) if (!order.includes(r.section)) order.push(r.section);
  const winner = new Map<string, CodeownersRule>();
  for (const r of rules) {
    if (
      r.exclude === true &&
      !winner.has(r.section) &&
      matches(r.glob ?? r.pattern, path, r.exact)
    ) {
      winner.set(r.section, r);
    }
  }
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i] as CodeownersRule;
    if (winner.has(r.section) || r.exclude === true) continue;
    if (matches(r.glob ?? r.pattern, path, r.exact)) winner.set(r.section, r);
  }
  if (winner.size === 0) return undefined;
  const owners: string[] = [];
  const lines: number[] = [];
  const contributed: boolean[] = [];
  for (const section of order) {
    const w = winner.get(section);
    if (w === undefined) continue;
    for (const o of w.owners) if (!owners.includes(o)) owners.push(o);
    lines.push(w.line);
    contributed.push(w.exclude !== true && w.owners.length > 0);
  }
  return { owners, lines, contributed };
}

const SEARCH_ORDER: Readonly<Record<CodeownersProvider, readonly string[]>> = {
  github: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"],
  gitlab: ["CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS"],
};

/**
 * The CODEOWNERS file the forge itself uses: the first one in its documented order, past only those
 * confirmed absent (`missing`, or never fetched). A higher-priority file that failed to fetch or was
 * over the size cap hides the ones after it, so the answer is `undefined`, not a file the forge does
 * not read.
 */
export function effectiveCodeowners(
  rows: readonly RepoFileRow[],
  provider: CodeownersProvider,
): RepoFileRow | undefined {
  for (const path of SEARCH_ORDER[provider]) {
    const row = rows.find((r) => r.path === path);
    if (row === undefined || row.status === "missing") continue;
    return row.status === "found" ? row : undefined;
  }
  return undefined;
}
