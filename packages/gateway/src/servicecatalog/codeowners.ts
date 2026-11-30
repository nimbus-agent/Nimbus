// Phase 8 S1b: CODEOWNERS parsing and matching (GitHub and GitLab semantics). Pure.
//
// Matching follows the forges' documented rules: gitignore-style patterns, the LAST matching rule
// wins (per GitLab section, with the sections' owners combined), a rule with no owners leaves the path
// unowned (inside a GitLab section it takes the section's default owners), and a backslash escapes a
// space. A pattern with a slash at its start or in its middle is anchored at the repository root; one
// without (or with only a trailing slash) matches at any depth; a trailing slash matches a directory
// and everything beneath it; a pattern matching a directory also owns what is beneath it, except one
// ending in `/*`, which matches direct children only (GitHub: `docs/*` does not own
// `docs/build-app/x`). The matcher walks segments with a set of reachable positions; no regex is
// built from a pattern, so a hostile pattern costs at most pattern x path work.

import type { RepoFileRow } from "./repo-file-store.ts";

export type CodeownersRule = {
  readonly pattern: string;
  readonly owners: readonly string[];
  readonly line: number;
  /** GitLab section, lower-cased; `""` before any section (and always on GitHub). */
  readonly section: string;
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
      out += "#";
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
    if (ch === BACKSLASH && line[i + 1] === " ") {
      cur += " ";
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

// A GitLab section header: `[Name]`, `^[Name]` (optional), `[Name][2]` (approvals), default owners after.
const SECTION_HEADER = /^\^?\[([^\]]+)\](?:\[\d+\])?\s*(.*)$/;

export function parseCodeowners(text: string): { rules: CodeownersRule[]; skipped: number } {
  const rules: CodeownersRule[] = [];
  let skipped = 0;
  let section = "";
  let defaults: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = stripComment(lines[n] as string).trim();
    if (raw === "") continue;
    const header = SECTION_HEADER.exec(raw);
    if (header !== null) {
      section = (header[1] as string).trim().toLowerCase();
      defaults = tokens(header[2] ?? "");
      continue;
    }
    const [pattern, ...owners] = tokens(raw);
    if (pattern === undefined || pattern.length > MAX_PATTERN || rules.length >= MAX_RULES) {
      skipped++;
      continue;
    }
    rules.push({
      pattern,
      owners: owners.length === 0 && section !== "" ? defaults : owners,
      line: n + 1,
      section,
    });
  }
  return { rules, skipped };
}

/** `*` (any run inside a segment) and `?` (one character) against one path segment. */
function globSegment(pat: string, seg: string): boolean {
  let reach = new Set<number>([0]);
  for (const ch of pat) {
    const next = new Set<number>();
    for (const j of reach) {
      if (ch === "*") {
        for (let k = j; k <= seg.length; k++) next.add(k);
      } else if (j < seg.length && (ch === "?" || seg[j] === ch)) {
        next.add(j + 1);
      }
    }
    reach = next;
    if (reach.size === 0) return false;
  }
  return reach.has(seg.length);
}

/** Path-segment prefix lengths an anchored pattern can consume (`**` = zero or more segments). */
function anchoredReach(pat: readonly string[], segs: readonly string[]): Set<number> {
  let reach = new Set<number>([0]);
  for (const ps of pat) {
    const next = new Set<number>();
    for (const j of reach) {
      if (ps === "**") {
        for (let k = j; k <= segs.length; k++) next.add(k);
      } else if (j < segs.length && globSegment(ps, segs[j] as string)) {
        next.add(j + 1);
      }
    }
    reach = next;
    if (reach.size === 0) break;
  }
  return reach;
}

function matches(pattern: string, path: string): boolean {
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
      if (globSegment(p, segs[i] as string) && (!dirOnly || i < segs.length - 1)) return true;
    }
    return false;
  }
  const pat = p.split("/");
  const childrenOnly = pat[pat.length - 1] === "*";
  for (const k of anchoredReach(pat, segs)) {
    if (k === segs.length && !dirOnly) return true;
    if (k > 0 && k < segs.length && !childrenOnly) return true;
  }
  return false;
}

/**
 * The owners of `path`: in each section the LAST matching rule decides, and the sections' owners are
 * combined in the order the sections first appear (GitHub has one section, so this is plain
 * last-match-wins). `undefined` when no rule in any section matches; `[]` when the matches leave the
 * path unowned.
 */
export function ownersForPath(
  rules: readonly CodeownersRule[],
  path: string,
): readonly string[] | undefined {
  const order: string[] = [];
  for (const r of rules) if (!order.includes(r.section)) order.push(r.section);
  const winner = new Map<string, readonly string[]>();
  for (let i = rules.length - 1; i >= 0; i--) {
    const r = rules[i] as CodeownersRule;
    if (winner.has(r.section)) continue;
    if (matches(r.pattern, path)) winner.set(r.section, r.owners);
  }
  if (winner.size === 0) return undefined;
  const out: string[] = [];
  for (const section of order) {
    for (const o of winner.get(section) ?? []) if (!out.includes(o)) out.push(o);
  }
  return out;
}

const SEARCH_ORDER: Readonly<Record<"github" | "gitlab", readonly string[]>> = {
  github: [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"],
  gitlab: ["CODEOWNERS", "docs/CODEOWNERS", ".gitlab/CODEOWNERS"],
};

/** The CODEOWNERS file the forge itself uses: the first `found` one in its documented order. */
export function effectiveCodeowners(
  rows: readonly RepoFileRow[],
  provider: "github" | "gitlab",
): RepoFileRow | undefined {
  for (const path of SEARCH_ORDER[provider]) {
    const row = rows.find((r) => r.path === path && r.status === "found");
    if (row !== undefined) return row;
  }
  return undefined;
}
