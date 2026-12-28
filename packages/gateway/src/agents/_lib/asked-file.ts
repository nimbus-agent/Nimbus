/** The file a report about teammates is asked about, and whether something they share names it. */
import type { Database } from "bun:sqlite";
import { escapeLikeWildcards } from "./match-token.ts";

export interface AskedFile {
  /** The file's node in the local graph; null when no code indexed on this machine has the file. */
  readonly entityId: string | null;
  /** The file's own name. Nothing else of the path is ever sent to a teammate. */
  readonly name: string;
  /** The path with `/`: the indexed one when exactly one fits what was asked, else what was asked. */
  readonly path: string;
}

/** Characters that end a path in a sentence, a link or a list. */
const AROUND_A_PATH: ReadonlySet<string> = new Set(" \t\r\n\"'`()<>[]{}|,;:*=#?");

/** `file` with `/` between its parts, and without what only means something in one folder (`./`, `../`). */
function plainPath(file: string): string {
  const parts = file.split(/[\\/]/).filter((part) => part !== "" && part !== ".");
  return parts.slice(parts.lastIndexOf("..") + 1).join("/");
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Whether two paths can lead to the same file: one is the whole end of the other. */
function sameEnd(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Finds the file meant by `file`: a path as someone typed it, or a code symbol's label (`name — path`). */
export function resolveAskedFile(db: Database, file: string): AskedFile {
  const symbol = db
    .query(
      `SELECT json_extract(metadata, '$.file') AS file FROM graph_entity
       WHERE type = 'symbol' AND label = ? LIMIT 1`,
    )
    .get(file) as { file: string | null } | null;
  const asked = plainPath(symbol?.file ?? file);
  const indexed = db
    .query(
      String.raw`SELECT id, label FROM graph_entity WHERE type = 'source_file'
         AND (label LIKE ?1 ESCAPE '\' OR label LIKE '%/' || ?1 ESCAPE '\')
       ORDER BY length(label), label, id`,
    )
    .all(escapeLikeWildcards(fileName(asked))) as { id: string; label: string }[];
  const fitting = indexed.filter((f) => sameEnd(f.label.toLowerCase(), asked.toLowerCase()));
  const [first] = fitting;
  if (first === undefined) return { entityId: null, name: fileName(asked), path: asked };
  const path = fitting.every((f) => f.label === first.label) ? first.label : asked;
  return { entityId: first.id, name: fileName(path), path };
}

/** Whether what stands before the name lets it be the asked file: no longer name, no other folder. */
function leadsTo(before: string, asked: AskedFile): boolean {
  const last = before.at(-1) ?? "";
  if (last !== "/" && last !== "\\") return !/[\p{L}\p{N}_.-]/u.test(last);
  let start = before.length;
  while (start > 0 && !AROUND_A_PATH.has(before.charAt(start - 1))) start -= 1;
  return sameEnd(plainPath(before.slice(start) + asked.name), asked.path);
}

function namesFile(text: string, asked: AskedFile): boolean {
  if (asked.name === "") return false;
  for (let at = text.indexOf(asked.name); at !== -1; at = text.indexOf(asked.name, at + 1)) {
    const end = at + asked.name.length;
    // `session.ts` is neither `session.tsx` nor `session.ts.snap`; a full stop after it ends a sentence.
    if (/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(text.slice(end, end + 2))) continue;
    // One character more than the asked path has shows whether the path in the text goes on.
    if (leadsTo(text.slice(Math.max(0, end - asked.path.length - 1), at), asked)) return true;
  }
  return false;
}

/**
 * Whether a teammate's item names the asked file, in its title or its text. The name alone is enough, since titles
 * rarely give a path; a path to another file of that name is not.
 */
export function mentionsFile(
  item: { readonly title: string; readonly snippet: string },
  asked: AskedFile,
): boolean {
  return namesFile(item.title, asked) || namesFile(item.snippet, asked);
}
