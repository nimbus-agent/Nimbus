import { posix } from "node:path";
import type { File } from "./analysis-state.ts";
import { type Declaration, declarationsOf } from "./file-index.ts";
import { indexFile } from "./index-file.ts";
import { innermostOpener, prepare, skipWs, skipWsBack } from "./lexical.ts";
import { isExportedAt } from "./module-shapes.ts";
import type { PackageSource } from "./package-sources.ts";

// ---------------------------------------------------------------------------------------------
// The one rule for following a value across files by a named import, shared by the write scan
// (a loop table, a write config passed by name) and the schema follower in
// `../connector-schema-source.ts` (a schema passed by name).
// ---------------------------------------------------------------------------------------------

/** The entry of `byRel` a RELATIVE specifier names from `fromRel`, trying the extensions Bun would. */
export function resolveSpecifier<T>(
  fromRel: string,
  spec: string,
  byRel: ReadonlyMap<string, T>,
): T | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const stem = base.replace(/\.[cm]?[jt]sx?$/, "");
  return byRel.get(base) ?? byRel.get(`${stem}.ts`) ?? byRel.get(`${stem}/index.ts`);
}

/**
 * The declaration of `name` in `host` when `host` binds that name exactly once, by declaring it
 * with `export` at its top level; otherwise undefined. The binding a module EXPORTS can differ from
 * a same-named private one beside it (`export { WRITES as ACTIONS }`, `export * from`), and a
 * re-export is not followed.
 */
export function exportedTopLevelDeclaration(host: File, name: string): Declaration | undefined {
  const s = host.p.blank;
  const sites = host.ix.bindings.filter((b) => b.name === name);
  const only = sites.length === 1 ? sites[0] : undefined;
  const d = only === undefined ? undefined : host.ix.declarations.find((x) => x.nameAt === only.at);
  return d !== undefined && isExportedAt(s, d.at) && innermostOpener(s, d.at) < 0 ? d : undefined;
}

/**
 * Whether the identifier of length `len` at `o` is an object-literal property KEY (`{ name: x }`,
 * `, name: x`), not a value. A ternary's `? name :` and a shorthand `{ name }` are values.
 */
export function isPropertyKeyAt(s: string, o: number, len: number): boolean {
  const before = s.charAt(skipWsBack(s, o - 1));
  return (before === "{" || before === ",") && s.charAt(skipWs(s, o + len)) === ":";
}

function fileOf(src: PackageSource): File {
  const p = prepare(src);
  return { p, ix: indexFile(p) };
}

/**
 * Indexed files per `sources` array — one scan's or one test file's package — keyed by path. An
 * entry is reused only for the identical text, so a caller handing the same path different text
 * (a fixture) gets a fresh index, and results never depend on what ran before. A WeakMap: a
 * `sources` array no caller holds any more takes its cache with it.
 */
const INDEXED = new WeakMap<
  readonly PackageSource[],
  Map<string, { readonly text: string; readonly file: File }>
>();

function cachedFileOf(sources: readonly PackageSource[], src: PackageSource): File {
  let byPath = INDEXED.get(sources);
  if (byPath === undefined) {
    byPath = new Map();
    INDEXED.set(sources, byPath);
  }
  const hit = byPath.get(src.rel);
  if (hit !== undefined && hit.text === src.text) return hit.file;
  const file = fileOf(src);
  byPath.set(src.rel, { text: src.text, file });
  return file;
}

/**
 * The offset of the `const` keyword of a `const name = ...` in `code`, read the
 * way the scan reads a declaration: with strings blanked and a type annotation skipped whole
 * (generics and arrow types included). The first UNANNOTATED one wins, as before annotations were
 * read at all, so a file that declares `name` both ways inside different functions keeps the one it
 * always had; the first annotated one only when there is none. undefined when there is neither.
 *
 * Precondition: `code` is COMMENT-FREE (`stripComments` output). The offset is one into the text
 * `prepare` reads, which strips comments; on raw text with comments it would point elsewhere.
 */
export function constDeclarationAt(code: string, name: string): number | undefined {
  const { blank } = prepare({ rel: "", text: code });
  const consts = declarationsOf(blank).filter((d) => d.isConst && d.name === name);
  const annotated = (d: Declaration): boolean =>
    blank.charAt(skipWs(blank, d.nameAt + name.length)) === ":";
  return (consts.find((d) => !annotated(d)) ?? consts[0])?.at;
}

/**
 * The `export const name` that the file `importerRel` (text `importerCode`) imports by name: the
 * importer binds `name` exactly once, and that binding is an UNALIASED named import (no alias,
 * namespace or default import) from a relative specifier naming a file in `sources`, which declares
 * it once, at its top level, with `export` ({@link exportedTopLevelDeclaration}). Returns the host's
 * package path, comment-free text and the declaration's `const` offset; undefined otherwise.
 */
export function importedConstSource(
  sources: readonly PackageSource[],
  importerRel: string,
  importerCode: string,
  name: string,
): { readonly rel: string; readonly code: string; readonly at: number } | undefined {
  const importer = cachedFileOf(sources, { rel: importerRel, text: importerCode });
  const bindings = importer.ix.bindings.filter((b) => b.name === name);
  const only = bindings.length === 1 ? bindings[0] : undefined;
  const imported = importer.ix.namedImports.find((i) => i.at === only?.at);
  if (imported === undefined || imported.imported !== imported.local) return undefined;
  const byRel = new Map(sources.map((s) => [s.rel, s]));
  const hostSource = resolveSpecifier(importerRel, imported.spec ?? "", byRel);
  if (hostSource === undefined) return undefined;
  const host = cachedFileOf(sources, hostSource);
  const d = exportedTopLevelDeclaration(host, name);
  return d?.isConst === true ? { rel: host.p.rel, code: host.p.code, at: d.at } : undefined;
}
