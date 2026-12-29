/**
 * Documents that are an index page plus a folder of pages.
 *
 * The old path of a split document stays as its index, so a page that nobody lists there is a page nobody finds.
 * `doc-folders.test.ts` holds the two together. To split another document, add it to {@link SPLIT_DOCS}.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

import { blankFences } from "./doc-sections.ts";

export interface SplitDoc {
  /** Repo-relative path of the index page. */
  readonly index: string;
  /** Repo-relative path of the folder that holds its pages. */
  readonly folder: string;
}

export const SPLIT_DOCS: readonly SplitDoc[] = [
  { index: "docs/SECURITY-INVARIANTS.md", folder: "docs/security-invariants" },
  { index: "docs/architecture.md", folder: "docs/architecture" },
  { index: "docs/roadmap.md", folder: "docs/roadmap" },
  { index: "docs/schema-reference.md", folder: "docs/schema" },
];

/** The pages of a split document, file name to text, in a stable order. */
export function readPages(repoRoot: string, doc: SplitDoc): Map<string, string> {
  const dir = join(repoRoot, doc.folder);
  if (!existsSync(dir)) return new Map();
  const names = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  return new Map(names.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}

/** A document as one text: its index followed by all its pages, or just the file when it is not split. */
export function readDocSet(repoRoot: string, path: string): string {
  const index = readFileSync(join(repoRoot, path), "utf8");
  const doc = SPLIT_DOCS.find((d) => d.index === path);
  return doc === undefined ? index : [index, ...readPages(repoRoot, doc).values()].join("\n");
}

/**
 * {@link docSetIssues} of every split document in a repository. An index that links no page is read as a document that is
 * not split: the small repositories in tests hold such files. `doc-folders.test.ts` asks the real ones without that.
 */
export function splitDocIssues(repoRoot: string): string[] {
  return SPLIT_DOCS.flatMap((doc) => {
    const path = join(repoRoot, doc.index);
    const index = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (pagesLinkedFrom(doc, index).size === 0) return [];
    return docSetIssues(doc, index, readPages(repoRoot, doc));
  });
}

/** What is wrong between an index and its pages (file name to text); empty when they agree. */
export function docSetIssues(
  doc: SplitDoc,
  index: string,
  pages: ReadonlyMap<string, string>,
): string[] {
  if (pages.size === 0) return [`${doc.folder} holds no page`];
  const linked = pagesLinkedFrom(doc, index);
  const issues: string[] = [];
  for (const name of [...linked].filter((n) => !pages.has(n)))
    issues.push(`${doc.index} links to ${doc.folder}/${name}, which does not exist`);
  const back = posix.relative(doc.folder, doc.index);
  for (const [name, text] of pages) {
    const path = `${doc.folder}/${name}`;
    if (!linked.has(name)) issues.push(`${path} is not linked from ${doc.index}`);
    const titles = blankFences(text).match(/^# .+$/gm) ?? [];
    if (titles.length !== 1 || !text.startsWith("# "))
      issues.push(`${path} must have one # heading, on its first line`);
    if (!text.includes(`](${back})`)) issues.push(`${path} has no link back to ${back}`);
  }
  return issues;
}

function pagesLinkedFrom(doc: SplitDoc, index: string): Set<string> {
  const names = new Set<string>();
  for (const [, target = ""] of blankFences(index).matchAll(/\]\(([^)#\s]+)/g)) {
    const path = posix.join(posix.dirname(doc.index), target);
    if (posix.dirname(path) === doc.folder && path.endsWith(".md")) names.add(posix.basename(path));
  }
  return names;
}

/** Tables the schema pages create that the index has no row for. */
export function unlistedTables(index: string, pages: ReadonlyMap<string, string>): string[] {
  const listed = new Set([...index.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]));
  const created = [...pages.values()].flatMap((text) =>
    [...text.matchAll(/^CREATE (?:VIRTUAL )?TABLE (?:IF NOT EXISTS )?(\w+)/gm)].map(
      ([, name = ""]) => name,
    ),
  );
  return [...new Set(created)].filter((name) => !listed.has(name));
}
