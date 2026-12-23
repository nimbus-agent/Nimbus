/**
 * Terraform's syntax, split into tokens with their place in the file. Anything it does not know is an
 * error, never a guess: the draft edits text by position.
 */
import { DraftRefusal, NOT_UNDERSTOOD } from "./refusal.ts";

export interface Token {
  readonly kind: "ident" | "number" | "string" | "heredoc" | "punct" | "newline";
  readonly start: number;
  readonly end: number;
  /** As written; for a heredoc, its body. */
  readonly text: string;
  /** The value of a string or a heredoc; undefined when it holds a template. */
  readonly value?: string | undefined;
  /** Where a heredoc's body starts. */
  readonly bodyStart?: number;
}

export const notUnderstood = (): DraftRefusal => new DraftRefusal(NOT_UNDERSTOOD);

const SKIPPED = /[ \t]+|(?:#|\/\/)[^\n]*|\/\*[\s\S]*?\*\//y;
const HEREDOC = /<<-?([\p{ID_Start}_][\p{ID_Continue}-]*)\r?\n/uy;
const SIMPLE: readonly (readonly [Token["kind"], RegExp])[] = [
  ["newline", /\r?\n/y],
  ["ident", /[\p{ID_Start}_][\p{ID_Continue}-]*/uy],
  ["number", /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y],
  ["punct", /\.\.\.|=>|==|!=|<=|>=|&&|\|\||[{}[\]()=,:.?+\-*/%<>!]/y],
];
const HCL_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  '"': '"',
  "\\": "\\",
};

function matchAt(re: RegExp, text: string, at: number): RegExpExecArray | null {
  re.lastIndex = at;
  return re.exec(text);
}

/** `$${` and `%%{` stand for `${` and `%{`. */
export const withoutTemplateEscapes = (text: string): string => text.replace(/([$%])\1\{/g, "$1{");

/** Whether a template starts at `at`. Three marks in a row can be read two ways, so they are refused. */
function templateAt(text: string, at: number): "none" | "escaped" | "open" {
  const mark = text[at];
  if (mark !== "$" && mark !== "%") return "none";
  if (text.startsWith(`${mark}${mark}${mark}{`, at)) throw notUnderstood();
  if (text.startsWith(`${mark}${mark}{`, at)) return "escaped";
  return text[at + 1] === "{" ? "open" : "none";
}

function hclValue(inner: string): string {
  return inner.replace(
    /\\u([\da-fA-F]{4})|\\U([\da-fA-F]{8})|\\([\s\S]?)|([$%])\4\{/g,
    (_all, short?: string, long?: string, one?: string, mark?: string) => {
      if (mark !== undefined) return `${mark}{`;
      const code = short ?? long;
      if (code !== undefined) {
        const point = Number.parseInt(code, 16);
        if (point > 0x10ffff) throw notUnderstood();
        return String.fromCodePoint(point);
      }
      const escaped = HCL_ESCAPES[one ?? ""];
      if (escaped === undefined) throw notUnderstood();
      return escaped;
    },
  );
}

function jsonValue(inner: string): string {
  try {
    return JSON.parse(`"${withoutTemplateEscapes(inner)}"`) as string;
  } catch {
    throw notUnderstood();
  }
}

type Syntax = "hcl" | "json";

function stringToken(text: string, start: number, syntax: Syntax): Token {
  let at = start + 1;
  let template = false;
  while (text[at] !== '"') {
    const c = text[at];
    if (c === undefined || c === "\n" || c === "\r") throw notUnderstood();
    const found = templateAt(text, at);
    if (found === "open") {
      template = true;
      at = scan(text, at + 2, "hcl", true).end;
    } else if (found === "escaped") at += 3;
    else at += c === "\\" ? 2 : 1;
  }
  const inner = text.slice(start + 1, at);
  const read = syntax === "hcl" ? hclValue : jsonValue;
  return {
    kind: "string",
    start,
    end: at + 1,
    text: text.slice(start, at + 1),
    value: template ? undefined : read(inner),
  };
}

function hasTemplate(body: string): boolean {
  let at = body.search(/[$%]/);
  while (at >= 0 && at < body.length) {
    const found = templateAt(body, at);
    if (found === "open") return true;
    at += found === "escaped" ? 3 : 1;
  }
  return false;
}

function heredocToken(text: string, start: number, opened: RegExpExecArray): Token {
  const marker = opened[1] ?? "";
  const bodyStart = start + opened[0].length;
  let at = bodyStart;
  for (;;) {
    const newline = text.indexOf("\n", at);
    const line = text.slice(at, newline === -1 ? text.length : newline).replace(/\r$/, "");
    if (line.trimStart() === marker) {
      const body = text.slice(bodyStart, at);
      return {
        kind: "heredoc",
        start,
        end: at + line.length,
        text: body,
        value: hasTemplate(body) ? undefined : withoutTemplateEscapes(body),
        bodyStart,
      };
    }
    // The marker with spaces after it: Terraform's versions do not agree on it.
    if (newline === -1 || line.trim() === marker) throw notUnderstood();
    at = newline + 1;
  }
}

function tokenAt(text: string, at: number, syntax: Syntax): Token {
  if (text[at] === '"') return stringToken(text, at, syntax);
  const heredoc = matchAt(HEREDOC, text, at);
  if (heredoc !== null) return heredocToken(text, at, heredoc);
  if (text.startsWith("/*", at)) throw notUnderstood();
  for (const [kind, re] of SIMPLE) {
    const found = matchAt(re, text, at);
    if (found !== null) {
      return { kind, start: at, end: at + found[0].length, text: found[0] };
    }
  }
  throw notUnderstood();
}

/** The tokens from `from` on: to the end of the text, or to the `}` that closes a template. */
function scan(
  text: string,
  from: number,
  syntax: Syntax,
  inTemplate: boolean,
): { readonly tokens: readonly Token[]; readonly end: number } {
  const tokens: Token[] = [];
  let at = from;
  let depth = 0;
  while (at < text.length) {
    const skipped = matchAt(SKIPPED, text, at);
    if (skipped !== null) {
      at += skipped[0].length;
      continue;
    }
    const token = tokenAt(text, at, syntax);
    at = token.end;
    if (token.kind === "punct" && token.text === "{") depth += 1;
    if (token.kind === "punct" && token.text === "}") {
      if (depth === 0 && inTemplate) return { tokens, end: at };
      depth -= 1;
    }
    tokens.push(token);
  }
  if (inTemplate) throw notUnderstood();
  return { tokens, end: at };
}

export function terraformTokens(text: string): readonly Token[] {
  return scan(text, 0, "hcl", false).tokens;
}

/** The tokens of a JSON text that sits in `text`, without its line breaks. */
export function jsonTokens(text: string, start: number, end: number): readonly Token[] {
  return scan(text.slice(0, end), start, "json", false).tokens.filter((t) => t.kind !== "newline");
}
