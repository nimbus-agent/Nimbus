/**
 * A policy document written out in full: lists, objects, strings, numbers, booleans and null, each
 * with its place in the file. No reference, call, template or operator is read.
 */
import { isDeepStrictEqual } from "node:util";
import { DraftRefusal } from "./refusal.ts";
import { jsonTokens, notUnderstood, type Token, withoutTemplateEscapes } from "./tokens.ts";

interface Placed {
  readonly start: number;
  readonly end: number;
}

export interface Item extends Placed {
  readonly value: Literal;
  /** Where the comma after it is. */
  readonly comma: number | undefined;
}

export type Literal = Placed &
  (
    | { readonly kind: "list"; readonly items: readonly Item[] }
    | { readonly kind: "object"; readonly members: ReadonlyMap<string, Literal> }
    | { readonly kind: "scalar"; readonly value: string | number | boolean | null }
  );

export const NOT_WRITTEN_OUT =
  "the policy is not written out in full: a draft needs policy = jsonencode({ ... }) or a heredoc of JSON, without variables, references or templates";

const notWrittenOut = (): DraftRefusal => new DraftRefusal(NOT_WRITTEN_OUT);

const WORDS: ReadonlyMap<string, boolean | null> = new Map([
  ["true", true],
  ["false", false],
  ["null", null],
]);

class Reader {
  #at = 0;
  readonly #tokens: readonly Token[];

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  next(): Token {
    const token = this.#tokens[this.#at];
    if (token === undefined) throw notWrittenOut();
    this.#at += 1;
    return token;
  }

  /** Takes the next token when it is this one. */
  take(text: string): Token | undefined {
    const token = this.#tokens[this.#at];
    if (token?.kind !== "punct" || token.text !== text) return undefined;
    this.#at += 1;
    return token;
  }

  skipLines(): boolean {
    const from = this.#at;
    while (this.#tokens[this.#at]?.kind === "newline") this.#at += 1;
    return this.#at > from;
  }

  done(): boolean {
    return this.#at === this.#tokens.length;
  }
}

function readList(r: Reader, start: number): Literal {
  const items: Item[] = [];
  for (;;) {
    r.skipLines();
    const close = r.take("]");
    if (close !== undefined) return { kind: "list", start, end: close.end, items };
    if (items.length > 0 && items.at(-1)?.comma === undefined) throw notWrittenOut();
    const value = readValue(r);
    r.skipLines();
    items.push({ value, start: value.start, end: value.end, comma: r.take(",")?.start });
  }
}

function readKey(r: Reader): string {
  const token = r.next();
  const key = token.kind === "ident" ? token.text : token.value;
  if (key === undefined || token.kind === "heredoc") throw notWrittenOut();
  if (r.take("=") === undefined && r.take(":") === undefined) throw notWrittenOut();
  return key;
}

function readObject(r: Reader, start: number): Literal {
  const members = new Map<string, Literal>();
  let separated = true;
  for (;;) {
    separated = r.skipLines() || separated;
    const close = r.take("}");
    if (close !== undefined) return { kind: "object", start, end: close.end, members };
    if (!separated) throw notWrittenOut();
    const key = readKey(r);
    if (members.has(key)) throw notWrittenOut();
    members.set(key, readValue(r));
    separated = r.take(",") !== undefined;
  }
}

function scalarOf(token: Token): string | number | boolean | null | undefined {
  if (token.kind === "string") return token.value;
  if (token.kind === "ident") return WORDS.get(token.text);
  if (token.kind !== "number") return undefined;
  const value = Number(token.text);
  return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

function readValue(r: Reader): Literal {
  const token = r.next();
  if (token.kind === "punct" && token.text === "[") return readList(r, token.start);
  if (token.kind === "punct" && token.text === "{") return readObject(r, token.start);
  const value = scalarOf(token);
  if (value === undefined) throw notWrittenOut();
  return { kind: "scalar", value, start: token.start, end: token.end };
}

export function plainValue(literal: Literal): unknown {
  if (literal.kind === "scalar") return literal.value;
  if (literal.kind === "list") return literal.items.map((i) => plainValue(i.value));
  return Object.fromEntries([...literal.members].map(([k, v]) => [k, plainValue(v)]));
}

function whole(tokens: readonly Token[]): Literal {
  const r = new Reader(tokens);
  const value = readValue(r);
  if (!r.done()) throw notWrittenOut();
  return value;
}

function fromHeredoc(text: string, { bodyStart, text: body, value }: Token): Literal {
  if (bodyStart === undefined || value === undefined) throw notWrittenOut();
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutTemplateEscapes(body)) as unknown;
  } catch {
    throw notWrittenOut();
  }
  const literal = whole(jsonTokens(text, bodyStart, bodyStart + body.length));
  if (!isDeepStrictEqual(plainValue(literal), parsed)) throw notUnderstood();
  return literal;
}

/** The document of `policy = jsonencode({ ... })` or `policy = <<EOF`, from the tokens after the `=`. */
export function policyLiteral(text: string, expression: readonly Token[]): Literal {
  const [first, open] = expression;
  const last = expression.at(-1);
  if (first?.kind === "heredoc" && expression.length === 1) return fromHeredoc(text, first);
  if (first?.text !== "jsonencode" || open?.text !== "(" || last?.text !== ")") {
    throw notWrittenOut();
  }
  const inner = expression.slice(2, -1);
  const from = inner.findIndex((t) => t.kind !== "newline");
  const to = inner.findLastIndex((t) => t.kind !== "newline");
  return whole(inner.slice(Math.max(from, 0), to + 1));
}
