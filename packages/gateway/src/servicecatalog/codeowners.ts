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
const SECTION_HEADER = /^\^?\[([^\]]+)\](?:\[\d+\])?(.*)$/;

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

type ParseState = {
  rules: CodeownersRule[];
  skipped: number;
  section: string;
  defaults: string[];
};

/** The owners a rule carries: none for an exclusion, the section defaults for a bare pattern. */
function ruleOwners(
  exclude: boolean,
  owners: readonly string[],
  st: ParseState,
): readonly string[] {
  if (exclude) return [];
  if (owners.length === 0 && st.section !== "") return st.defaults;
  return owners.filter(isOwnerToken);
}

/** One rule line (not a header): pushed onto `st.rules`, or counted as skipped. */
function readRule(raw: string, provider: CodeownersProvider, st: ParseState, line: number): void {
  const [first, ...owners] = tokens(raw);
  const exclude = provider === "gitlab" && first?.startsWith("!") === true;
  const pattern = exclude ? first?.slice(1) : first;
  if (
    pattern === undefined ||
    pattern === "" ||
    pattern.length > MAX_PATTERN ||
    st.rules.length >= MAX_RULES
  ) {
    st.skipped++;
    return;
  }
  const glob = provider === "gitlab" ? gitlabGlob(pattern) : undefined;
  st.rules.push({
    pattern,
    owners: ruleOwners(exclude, owners, st),
    line,
    section: st.section,
    ...(exclude ? { exclude: true } : {}),
    ...(glob === undefined ? {} : { glob }),
    ...(provider === "gitlab" && !pattern.endsWith("/") ? { exact: true } : {}),
  });
}

export function parseCodeowners(
  text: string,
  provider: CodeownersProvider,
): { rules: CodeownersRule[]; skipped: number } {
  const st: ParseState = { rules: [], skipped: 0, section: "", defaults: [] };
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = stripComment(lines[n] as string).trim();
    if (raw === "") continue;
    if (provider === "github" && githubUnsupported(raw)) {
      st.skipped++;
      continue;
    }
    const header = provider === "gitlab" ? SECTION_HEADER.exec(raw) : null;
    if (header === null) {
      readRule(raw, provider, st, n + 1);
    } else {
      st.section = (header[1] as string).trim().toLowerCase();
      st.defaults = tokens(header[2] ?? "").filter(isOwnerToken);
    }
  }
  return { rules: st.rules, skipped: st.skipped };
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

/** The pattern's characters with each run of `*` collapsed: a run matches exactly what one `*` does. */
function squashStars(pattern: string): string[] {
  const out: string[] = [];
  for (const ch of pattern) {
    if (ch !== "*" || out.at(-1) !== "*") out.push(ch);
  }
  return out;
}

/** `*` (any run inside a segment) and `?` (one character) against one path segment, by code point. */
function globSegment(pattern: string, segment: string): boolean {
  const seg = Array.from(segment);
  let reach = new Set<number>([0]);
  for (const ch of squashStars(pattern)) {
    reach = ch === "*" ? starStep(reach, seg.length) : charStep(reach, seg, ch);
    if (reach.size === 0) return false;
  }
  return reach.has(seg.length);
}

/** One pattern segment from the reachable positions: `**` = zero or more segments, else one glob. */
function anchoredStep(
  ps: string,
  reach: ReadonlySet<number>,
  segs: readonly string[],
): Set<number> {
  // Zero or more segments from the smallest reachable position, expanded once.
  if (ps === "**") return starStep(reach, segs.length);
  const next = new Set<number>();
  for (const j of reach) {
    if (j < segs.length && globSegment(ps, segs[j] as string)) next.add(j + 1);
  }
  return next;
}

/** Path-segment prefix lengths an anchored pattern can consume (`**` = zero or more segments). */
function anchoredReach(pat: readonly string[], segs: readonly string[]): Set<number> {
  let reach = new Set<number>([0]);
  for (const ps of pat) {
    reach = anchoredStep(ps, reach, segs);
    if (reach.size === 0) break;
  }
  return reach;
}

/** An unanchored pattern: one segment at any depth, the file itself or a directory above it. */
function matchesAnySegment(p: string, segs: readonly string[], dirOnly: boolean, exact: boolean) {
  for (let i = 0; i < segs.length; i++) {
    const last = i === segs.length - 1;
    if (exact && !last) continue;
    if (globSegment(p, segs[i] as string) && (!dirOnly || !last)) return true;
  }
  return false;
}

/** An anchored pattern: whether some reachable prefix is the whole path, or a directory above it. */
function matchesAnchored(p: string, segs: readonly string[], dirOnly: boolean, exact: boolean) {
  const pat = p.split("/");
  // `/docs/*` owns direct children only; `/docs/*/` names directories, so it owns what is beneath them.
  const childrenOnly = !dirOnly && pat.at(-1) === "*";
  for (const k of anchoredReach(pat, segs)) {
    if (k === segs.length && !dirOnly) return true;
    if (k > 0 && k < segs.length && !childrenOnly && !exact) return true;
  }
  return false;
}

function matches(pattern: string, path: string, exact = false): boolean {
  let p = pattern;
  const dirOnly = p.endsWith("/");
  if (dirOnly) p = p.slice(0, -1);
  const anchored = p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  if (p === "") return false;
  const segs = path.split("/");
  return anchored
    ? matchesAnchored(p, segs, dirOnly, exact)
    : matchesAnySegment(p, segs, dirOnly, exact);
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
  const winner = sectionWinners(rules, path);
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

/** Per section the deciding rule: a matching exclusion first, else the LAST matching rule. */
function sectionWinners(
  rules: readonly CodeownersRule[],
  path: string,
): Map<string, CodeownersRule> {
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
  return winner;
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
