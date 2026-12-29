/** The file a report about teammates is asked about, and whether something they share names it. */
import type { Database } from "bun:sqlite";
import { escapeLikeLiteral } from "../../index/like-pattern.ts";

export interface AskedFile {
  /** The file's node in the local graph; null when this machine's index has no such file. */
  readonly entityId: string | null;
  /** The file's own name. Nothing else of the path is ever sent to a teammate. */
  readonly name: string;
  /** The folders above it, nearest first and in lower case, as indexed or, with no single fit, as typed. */
  readonly folders: readonly string[];
  /** The name of the folder all of that lies in; null when it is not known, or several fit. */
  readonly rootName: string | null;
}

/** More than any title or preview a teammate's gateway sends; the rest of a longer text is not read. */
const MAX_TEXT = 1000;

/** What a longer name is made of. Scripts that write words together, or a prefix before a hyphen, are left out. */
const WORD = String.raw`\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{N}_`;
const LONGER_BEFORE = new RegExp(`[${WORD}.]-*$`, "u");
const LONGER_AFTER = new RegExp(String.raw`^(?:-*|\.)[${WORD}]`, "u");

/** `_words_`, as Markdown writes italics; `__init__.py` is a name. */
const ITALICS = new RegExp(String.raw`(?<![${WORD}])_([^\s_](?:.*?[^\s_])?)_(?![${WORD}])`, "gu");

/** What stands before a path in a sentence. Closing brackets are not in it: they end a folder's name. */
const OPENING = "[\\s\"'`([{<>:=,;|]";
const PATH_BEGINS = `(?:^|${OPENING})`;
/** The part before a path's first folder, when it begins with a slash or a sign for the folders above. */
const FROM_ABOVE = new RegExp(String.raw`${PATH_BEGINS}(?:\.{1,3}|[…~@])?$`, "u");
const DIFF_SIDE = new RegExp(`${PATH_BEGINS}[ab]$`, "u");
/** A path from the top of a disk, or cut short in front. Only a drive letter tells that a space belongs to it. */
const WHOLE_PATH = new RegExp(
  String.raw`${PATH_BEGINS}(?:(?:\.{3}|[…~])?/(?:(?!${OPENING}).)*|[a-z]:/.*)$`,
  "iu",
);
const ADDRESS = new RegExp(
  String.raw`${PATH_BEGINS}[a-z][a-z\d+.-]*://((?:(?!${OPENING}).|:)*)$`,
  "iu",
);
/** A file's page at a code host (`/blob/main/src`): the branch or commit, and any folders behind it. */
const PAGE = /^[^/]+(?:\/[^/]+){2,}?\/(?:blob|tree|raw|blame|edit|src)\/([^/]+)(\/.+)?$/u;
/** A branch or commit that ends where it seems to. `fix` may be the first word of `fix/login`. */
const ONE_WORD_REF = /^(?:main|master|develop|trunk|head|[\da-f]{7,40})$/iu;

/** `file` with `/` between its parts, and without what only means something in one folder (`./`, `../`). */
function plainPath(file: string): string {
  const parts = file.split(/[\\/]/).filter((part) => part !== "" && part !== ".");
  return parts.slice(parts.lastIndexOf("..") + 1).join("/");
}

function split(path: string): Pick<AskedFile, "name" | "folders"> {
  const [name = "", ...folders] = path.split("/").toReversed();
  return { name, folders: folders.map((folder) => folder.toLowerCase()) };
}

/** Finds the file meant by `file`: a path as someone typed it, or a code symbol's label (`name — path`). */
export function resolveAskedFile(db: Database, file: string): AskedFile {
  const symbol = db
    .query(
      `SELECT json_extract(metadata, '$.file') AS file FROM graph_entity
       WHERE type = 'symbol' AND label = ? LIMIT 1`,
    )
    .get(file) as { file: string | null } | null;
  const asked = plainPath(symbol?.file ?? file.replace(/(?::\d+){1,2}$/, ""));
  const typed = { entityId: null, ...split(asked), rootName: null };
  const rows = db
    .query(
      String.raw`SELECT id, label, external_id FROM graph_entity WHERE type = 'source_file'
         AND (label LIKE ?1 ESCAPE '\' OR label LIKE '%/' || ?1 ESCAPE '\')
       ORDER BY length(label), label, id`,
    )
    .all(escapeLikeLiteral(typed.name)) as { id: string; label: string; external_id: string }[];
  const fitting = rows
    // The external id is `file:<the indexed folder>:<label>`.
    .map(({ id, label, external_id }) => ({
      id,
      label,
      root: plainPath(external_id.slice("file:".length, -label.length - 1)),
    }))
    .filter(({ root, label }) =>
      `/${root}/${label}`.toLowerCase().endsWith(`/${asked.toLowerCase()}`),
    );
  const [first] = fitting;
  if (first === undefined) return typed;
  if (fitting.some((f) => f.label !== first.label)) return { ...typed, entityId: first.id };
  const oneRoot = fitting.every((f) => f.root === first.root);
  return {
    entityId: first.id,
    ...split(first.label),
    rootName: oneRoot ? split(first.root).name.toLowerCase() : null,
  };
}

/**
 * Whether a path that ends in all of the file's own folders is still the file's, although `above`, the text before
 * them, does not end in the indexed folder's name: a teammate's folder may be called something else.
 */
function sameAbove(above: string, asked: AskedFile): boolean {
  if (DIFF_SIDE.test(above)) return true;
  const address = ADDRESS.exec(above)?.[1];
  const [, ref, foldersBehindRef] = PAGE.exec(address ?? "") ?? [];
  if (ref !== undefined && foldersBehindRef === undefined) return true;
  if (ref !== undefined && ONE_WORD_REF.test(ref)) return false;
  // On another disk or server nobody knows where the indexed folder would begin, so the file's own folders decide.
  // It takes one: `/srv/docs/README.md` says nothing for a README at the top.
  return asked.folders.length > 0 && (address !== undefined || WHOLE_PATH.test(above));
}

/** Whether the folders a text gives before the name, nearest first, are the asked file's. */
function sameFolders(given: readonly string[], asked: AskedFile): boolean {
  const known = [...asked.folders, ...(asked.rootName === null ? [] : [asked.rootName])];
  for (const [i, folder] of given.entries()) {
    const own = known[i];
    if (own === undefined) return true;
    if (folder.toLowerCase() === own) continue;
    const beginsHere =
      folder.toLowerCase().endsWith(own) && !LONGER_BEFORE.test(folder.slice(0, -own.length));
    if (beginsHere || FROM_ABOVE.test(folder)) return true;
    return i === asked.folders.length && sameAbove(given.slice(i).toReversed().join("/"), asked);
  }
  return true;
}

function namesFile(whole: string, asked: AskedFile): boolean {
  if (asked.name === "") return false;
  // A name without a dot may be an ordinary word: it is compared as written, and in small letters it needs a folder.
  const plainWord = !asked.name.includes(".");
  const needsFolder = plainWord && asked.name === asked.name.toLowerCase();
  const text = plainWord ? whole : whole.toLowerCase();
  const name = plainWord ? asked.name : asked.name.toLowerCase();
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    if (LONGER_AFTER.test(text.slice(at + name.length))) continue;
    const [beside = "", ...folders] = text.slice(0, at).split(/[\\/]/).toReversed();
    const inFolder = beside === "" && folders.length > 0;
    if (inFolder ? sameFolders(folders, asked) : !needsFolder && !LONGER_BEFORE.test(beside)) {
      return true;
    }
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
  return [item.title, item.snippet].some((whole) => {
    const text = whole.slice(0, MAX_TEXT);
    return namesFile(text, asked) || namesFile(text.replace(ITALICS, "$1"), asked);
  });
}
