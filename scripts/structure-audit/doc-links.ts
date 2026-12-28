/** The links of a document: where each one leads, and whether the section it names is there. */

import { dirname, isAbsolute, relative, resolve } from "node:path";
import { blankFences, pageSections } from "./doc-sections.ts";
import { REPO_ROOT } from "./lib.ts";

export type Reference = {
  source: string;
  sourceLine: number;
  raw: string;
  target: string;
  lineHint?: number;
};

/** A link that names a section, or a file of this repository by its GitHub address (`section` may then be empty). */
export type SectionReference = Reference & { section: string };

export type Issue = {
  ref: Reference;
  reason: string;
};

/** This repository's files by their GitHub address, which is how the documentation site links to them. */
const OWN_FILE_URL = "https://github.com/nimbus-agent/Nimbus/blob/main/";

const PATH_REJECT_CHARS = ["<", ">", "*", "?", "{", "}", "[", "]", "$", "(", ")", "|", " "];

function hasRejectChar(s: string): boolean {
  for (const ch of PATH_REJECT_CHARS) if (s.includes(ch)) return true;
  return false;
}

export function looksLikePathTarget(s: string): boolean {
  if (!s) return false;
  if (s.startsWith("http://") || s.startsWith("https://")) return false;
  if (s.startsWith("mailto:")) return false;
  if (s.startsWith("#")) return false;
  if (s.startsWith("@")) return false;
  if (s.startsWith("~")) return false;
  if (hasRejectChar(s)) return false;
  return true;
}

export function splitTargetParts(raw: string): { path: string; lineHint?: number } {
  const anchorIx = raw.indexOf("#");
  const noAnchor = anchorIx >= 0 ? raw.slice(0, anchorIx) : raw;
  const m = /^(.*?):(\d+)$/.exec(noAnchor);
  if (m) return { path: m[1] ?? "", lineHint: Number(m[2]) };
  return { path: noAnchor };
}

export function offsetToLine(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Blank the CONTENTS of inline code spans, preserving length (and therefore
 * every byte offset, which the line reporter depends on).
 *
 * A doc that documents link syntax writes it in backticks — this gate's own
 * entry in `nimbus-file-map.md` describes itself as catching "broken
 * `[text](path)` and backtick path refs". Read literally, that is a link to a
 * file named `path`, and the gate reported it as broken. Quoted syntax is not
 * a reference.
 *
 * Only the markdown-LINK pass masks: `extractBacktickPaths` deliberately reads
 * inside backticks, since a backticked path IS a reference there.
 */
export function maskInlineCode(text: string): string {
  return text.replace(/`([^`\n]*)`/g, (whole) => " ".repeat(whole.length));
}

export function* extractMarkdownLinks(text: string): Generator<{ raw: string; offset: number }> {
  const re = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const masked = maskInlineCode(text);
  for (const m of masked.matchAll(re)) {
    if (m[1] !== undefined && m.index !== undefined) {
      yield { raw: m[1], offset: m.index };
    }
  }
}

export function resolveMarkdownTarget(rawTarget: string, sourceDoc: string): string | null {
  const { path } = splitTargetParts(rawTarget);
  if (!path) return null;
  if (!looksLikePathTarget(path)) return null;
  if (isAbsolute(path)) return null;
  const docDir = dirname(sourceDoc);
  const resolved = resolve(REPO_ROOT, docDir, path);
  const rel = relative(REPO_ROOT, resolved).replaceAll("\\", "/");
  if (rel.startsWith("..") || rel.startsWith("/")) return null;
  return rel;
}

function linkedFile(path: string, source: string, byUrl: boolean): string | null {
  if (byUrl) return path;
  return path === "" ? source : resolveMarkdownTarget(path, source);
}

/** The links of one document whose section is checked. */
export function sectionReferences(text: string, source: string): SectionReference[] {
  const prose = blankFences(text);
  const refs: SectionReference[] = [];
  for (const { raw, offset } of extractMarkdownLinks(prose)) {
    const byUrl = raw.startsWith(OWN_FILE_URL);
    if (!byUrl && !source.endsWith(".md")) continue;
    const [path = "", section = ""] = (byUrl ? raw.slice(OWN_FILE_URL.length) : raw).split("#");
    const target = linkedFile(path, source, byUrl);
    if (target === null || (!byUrl && section === "")) continue;
    refs.push({ source, sourceLine: offsetToLine(prose, offset), raw, target, section });
  }
  return refs;
}

/** What is wrong with them. `readDoc` gives a file's text, or undefined when there is no such file. */
export function sectionIssues(
  refs: readonly SectionReference[],
  readDoc: (rel: string) => string | undefined,
): Issue[] {
  const issues: Issue[] = [];
  const pages = new Map<string, ReadonlyMap<string, string>>();
  for (const ref of refs) {
    const text = readDoc(ref.target);
    if (text === undefined) {
      // A relative path belongs to `validate`, which knows the documents that may name what is not there yet.
      if (ref.raw.startsWith(OWN_FILE_URL)) issues.push({ ref, reason: "file does not exist" });
      continue;
    }
    if (ref.section === "" || !ref.target.endsWith(".md")) continue;
    const sections = pages.get(ref.target) ?? pageSections(text);
    pages.set(ref.target, sections);
    if (!sections.has(ref.section)) {
      issues.push({ ref, reason: `${ref.target} has no section "#${ref.section}"` });
    }
  }
  return issues;
}
