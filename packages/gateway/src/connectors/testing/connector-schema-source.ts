// Test support: reading a connector tool's input-schema keys out of the installed
// `@nimbus-dev/connectors` source as TEXT (it is never imported). Shared by
// `connector-writes/manifest.sync.test.ts` (a template key must be a declared key) and
// `connector-writes/c1-templates.test.ts` (a template's keys must EQUAL the declared set).
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import {
  constDeclarationAt,
  importedConstSource,
  type PackageSource,
} from "./connector-write-registrations.ts";

/**
 * The text of `const <name> = ...;` in `code`, ended at the first `;` outside brackets, or
 * `undefined` when `code` declares no such const. The declaration is found the way the write scan
 * finds one ({@link constDeclarationAt}): strings blanked, a type annotation skipped whole.
 * Precondition: `code` is COMMENT-FREE (`stripComments` output, as every caller passes); the
 * declaration's offset is read from comment-stripped text and applied to `code` as is.
 */
export function constStatement(code: string, name: string): string | undefined {
  const at = constDeclarationAt(code, name);
  return at === undefined ? undefined : statementFrom(code, at);
}

/**
 * The statement starting at `at` in `code`, ended at the first `;` outside brackets. Precondition:
 * `code` is the COMMENT-FREE text `at` was read from ({@link constDeclarationAt}, or the host text
 * {@link importedConstSource} returns with its offset).
 */
function statementFrom(code: string, at: number): string {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === ";" && depth === 0) return code.slice(at, i + 1);
  }
  return code.slice(at);
}

/** The top-level arguments of a call's `( ... )` text, split outside strings and brackets. */
export function topLevelArgs(call: string): string[] {
  const inner = call.slice(1, -1);
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote !== undefined) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(inner.slice(start).trim());
  return out;
}

/** An argument (or const right-hand side) that names a schema: `X` or `X.extend(...)`. */
const SCHEMA_REF = /^([A-Za-z_$][\w$]*)\s*(?:\.extend\s*\(|$)/;

/** A const statement whose value is a zod schema: `z.<...>` or `<const>.extend(...)`. */
function schemaConstBase(statement: string): { readonly base?: string } | undefined {
  const rhs = statement.slice(statement.indexOf("=") + 1).trim();
  if (/^z\s*\./.test(rhs)) return {};
  const m = /^([A-Za-z_$][\w$]*)\s*\.extend\s*\(/.exec(rhs);
  return m?.[1] === undefined ? undefined : { base: m[1] };
}

/** The shared mail kit, whose `emailToolSchemas` the draft and send tools pass by member (B3). */
const SHARED_EMAIL_KIT = "shared/imap-tool-kit.ts";

/**
 * An argument `emailToolSchemas.<member>`: the declaration of `<member>` in the shared mail kit,
 * when that file's `emailToolSchemas` const names it. Only that one shared object is followed.
 */
function sharedEmailSchemaDeclaration(
  sources: readonly PackageSource[],
  arg: string,
): string | undefined {
  const m = /^emailToolSchemas\.([A-Za-z_$][\w$]*)$/.exec(arg);
  const member = m?.[1];
  if (member === undefined) return undefined;
  const kit = stripComments(sources.find((s) => s.rel === SHARED_EMAIL_KIT)?.text ?? "");
  const table = constStatement(kit, "emailToolSchemas") ?? "";
  if (!new RegExp(String.raw`\b${member}\b`).test(table)) return undefined;
  const statement = constStatement(kit, member);
  return statement !== undefined && schemaConstBase(statement) !== undefined
    ? statement
    : undefined;
}

/** A const found by {@link constFollowed}: its statement, and the file (comment-free) holding it. */
interface FollowedConst {
  readonly statement: string;
  readonly code: string;
  readonly file: string | undefined;
}

/**
 * The const `name` that `code` (the file `file`) imports by name, by the write scan's own rule
 * ({@link importedConstSource}): `name` is bound once in `code`, by an unaliased named import from a
 * relative specifier naming a file in `sources`, whose module declares it once, at its top level,
 * with `export const`. Imports are read with strings and comments blanked, so an import-like line
 * inside a string is not one; a namespace or default import is never followed.
 */
function importedConst(
  sources: readonly PackageSource[],
  code: string,
  file: string,
  name: string,
): FollowedConst | undefined {
  const host = importedConstSource(sources, file, code, name);
  return host === undefined
    ? undefined
    : { statement: statementFrom(host.code, host.at), code: host.code, file: host.rel };
}

/**
 * The const `name` that `code` takes out of its registrar kit (`const { reg, name } = kit;`): the one
 * file under the same connector's `src/` that declares it as a schema. None when two files do.
 */
function kitConst(
  sources: readonly PackageSource[],
  code: string,
  file: string,
  name: string,
): FollowedConst | undefined {
  const taken = [...code.matchAll(/\bconst\s*\{([^{}]*)\}\s*=\s*kit\s*;/g)].some((m) =>
    (m[1] ?? "").split(",").some((part) => part.trim() === name),
  );
  const src = /^connectors\/[^/]+\/src\//.exec(file)?.[0];
  if (!taken || src === undefined) return undefined;
  const hosts = sources
    .filter((s) => s.rel.startsWith(src) && s.rel !== file)
    .flatMap((s) => {
      const host = stripComments(s.text);
      const statement = constStatement(host, name);
      return statement === undefined || schemaConstBase(statement) === undefined
        ? []
        : [{ statement, code: host, file: s.rel }];
    });
  return hosts.length === 1 ? hosts[0] : undefined;
}

/**
 * `const name` declared in `code` itself, else the one it imports by name ({@link importedConst}),
 * else the one its registrar kit carries ({@link kitConst}).
 */
function constFollowed(
  sources: readonly PackageSource[],
  code: string,
  file: string | undefined,
  name: string,
): FollowedConst | undefined {
  const local = constStatement(code, name);
  if (local !== undefined) return { statement: local, code, file };
  if (file === undefined) return undefined;
  return importedConst(sources, code, file, name) ?? kitConst(sources, code, file, name);
}

/**
 * The statement of the const `name` as `code` (the comment-free text of the package file `file`)
 * sees it: its own `const name`, else the one exported by the sibling module it imports `name` from
 * by name, unaliased. Used to read a write config passed by name (`triageConfig`).
 */
export function followedConstStatement(
  sources: readonly PackageSource[],
  code: string,
  file: string,
  name: string,
): string | undefined {
  return constFollowed(sources, code, file, name)?.statement;
}

/**
 * `call` plus the declaration of the schema const it passes as an argument (`schema` or
 * `schema.extend({...})`) and that const's `.extend(` base chain, plus one shared-kit exception:
 * an argument `emailToolSchemas.<member>` is followed into `shared/imap-tool-kit.ts`
 * ({@link sharedEmailSchemaDeclaration}), where the mail draft and send tools declare their input.
 * The const is the registering file's own, or — when `file` (that file's package path) is given —
 * one it imports by name from a sibling module ({@link importedConst}); the chain continues in the
 * file the const was found in. Nothing else the call names is followed: a key that appears only in
 * some other const is not the tool's input.
 */
export function withSchemaArgumentDeclarations(
  sources: readonly PackageSource[],
  code: string,
  call: string,
  file?: string,
): string {
  const parts = [call];
  const seen = new Set<string>();
  for (const arg of topLevelArgs(call)) {
    const shared = sharedEmailSchemaDeclaration(sources, arg);
    if (shared !== undefined) parts.push(shared);
    let name = SCHEMA_REF.exec(arg)?.[1];
    let here: { readonly code: string; readonly file: string | undefined } = { code, file };
    while (name !== undefined && !seen.has(name) && seen.size < 20) {
      seen.add(name);
      const found = constFollowed(sources, here.code, here.file, name);
      const schema = found === undefined ? undefined : schemaConstBase(found.statement);
      if (found === undefined || schema === undefined) break;
      parts.push(found.statement);
      here = found;
      name = schema.base;
    }
  }
  return parts.join("\n");
}

/**
 * The offset of the bracket closing the one opened at `open` in `code` (strings skipped), or -1
 * when it never closes.
 */
export function matchingClose(code: string, open: number): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (quote !== undefined) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The call `("<toolId>", ...)` that registers a READ tool in `code` (comment-free text): the text
 * from its `(` to the matching `)`, or `undefined` when `code` has no such registration. A name in
 * a tool-name array or a description is not preceded by `(`, so it is not matched.
 */
export function registrationCallOf(code: string, toolId: string): string | undefined {
  const m = new RegExp(String.raw`\(\s*"${toolId}"\s*,`).exec(code);
  if (m === null) return undefined;
  const close = matchingClose(code, m.index);
  return close < 0 ? undefined : code.slice(m.index, close + 1);
}

/**
 * The key of one object-literal entry: `key: value`, or a shorthand `key` (a schema const named by
 * its key, as `z.object({ monitorArn, name: ... })`). A shorthand carries no modifier here, so
 * {@link requiredInputKeys} reads it as required: the const's own `.optional()` is not in the text.
 */
function entryKey(entry: string): string | undefined {
  const t = entry.trim();
  return /^([A-Za-z_$][\w$]*)\s*:/.exec(t)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(t)?.[1];
}

/**
 * The input keys a tool declares: the top-level keys of every `z.object({ ... })` and
 * `.extend({ ... })` object literal in `declaration` (the text {@link withSchemaArgumentDeclarations}
 * returns for the tool's registering call), sorted and without repeats. Only those two shapes are
 * read, so a handler's own object literals (`mutates: ...`, query parameters) are not keys. An
 * empty result means the shape was not recognised: callers must treat that as a failure.
 */
export function declaredInputKeys(declaration: string): string[] {
  const keys = new Set<string>();
  for (const m of declaration.matchAll(/(?:\bz\.object|\.extend)\s*\(\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchingClose(declaration, open);
    if (close < 0) continue;
    for (const entry of topLevelArgs(`(${declaration.slice(open + 1, close)})`)) {
      const key = entryKey(entry);
      if (key !== undefined) keys.add(key);
    }
  }
  return [...keys].sort((a, b) => a.localeCompare(b));
}

/** An entry's modifiers that make a key not required: `.optional()`, `.default(`, `.nullish(`. */
const NOT_REQUIRED_MODIFIERS = [".optional(", ".default(", ".nullish("] as const;

/**
 * The subset of {@link declaredInputKeys} that is REQUIRED: a key whose zod entry carries none of
 * `.optional()`, `.default(` or `.nullish(`. Type-to-confirm may only name required keys (an
 * optional one can be unset, and then the write has no confirm text). Same shapes read, same
 * over-read of nested object keys: a nested optional key never makes a top-level one optional, and
 * a nested required key may appear here, so the caller checks only keys it expects at the top level.
 */
export function requiredInputKeys(declaration: string): string[] {
  const optional = new Set<string>();
  const keys = new Set<string>();
  for (const m of declaration.matchAll(/(?:\bz\.object|\.extend)\s*\(\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchingClose(declaration, open);
    if (close < 0) continue;
    for (const entry of topLevelArgs(`(${declaration.slice(open + 1, close)})`)) {
      const key = entryKey(entry);
      if (key === undefined) continue;
      keys.add(key);
      if (NOT_REQUIRED_MODIFIERS.some((mod) => entry.includes(mod))) optional.add(key);
    }
  }
  return [...keys].filter((k) => !optional.has(k)).sort((a, b) => a.localeCompare(b));
}
