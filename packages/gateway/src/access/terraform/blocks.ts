/** The blocks of a Terraform file: their type, labels, attributes and nested blocks. */
import { notUnderstood, type Token, terraformTokens } from "./tokens.ts";

export interface Attribute {
  readonly expression: readonly Token[];
  readonly start: number;
  readonly end: number;
}

export interface Block {
  readonly type: string;
  readonly labels: readonly string[];
  readonly attributes: ReadonlyMap<string, Attribute>;
  readonly blocks: readonly Block[];
}

const MAX_DEPTH = 50;
const OPENS = new Set(["{", "[", "("]);
const CLOSES = new Set(["}", "]", ")"]);

const isPunct = (t: Token | undefined, text: string): boolean =>
  t?.kind === "punct" && t.text === text;

/** Where the expression that starts at `from` ends: a line break or a `}` outside its brackets. */
function expressionEnd(tokens: readonly Token[], from: number): number {
  let depth = 0;
  for (let i = from; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t === undefined || (depth === 0 && (t.kind === "newline" || isPunct(t, "}")))) return i;
    if (t.kind !== "punct") continue;
    if (OPENS.has(t.text)) depth += 1;
    if (CLOSES.has(t.text)) depth -= 1;
  }
  if (depth !== 0) throw notUnderstood();
  return tokens.length;
}

interface Body {
  readonly attributes: ReadonlyMap<string, Attribute>;
  readonly blocks: readonly Block[];
  /** The index after the last token of the body. */
  readonly next: number;
}

function readLabels(tokens: readonly Token[], from: number): readonly string[] {
  const labels: string[] = [];
  for (let i = from; !isPunct(tokens[i], "{"); i += 1) {
    const t = tokens[i];
    const label = t?.kind === "ident" ? t.text : t?.value;
    if (label === undefined || t?.kind === "heredoc") throw notUnderstood();
    labels.push(label);
  }
  return labels;
}

function readAttribute(tokens: readonly Token[], from: number, to: number): Attribute {
  const expression = tokens.slice(from, to);
  const first = expression[0];
  const last = expression.at(-1);
  if (first === undefined || last === undefined) throw notUnderstood();
  return { expression, start: first.start, end: last.end };
}

/** Reads the attribute or the nested block that starts at `at` into the body; returns the index after it. */
function readItem(
  tokens: readonly Token[],
  at: number,
  depth: number,
  attributes: Map<string, Attribute>,
  blocks: Block[],
): number {
  const name = tokens[at];
  if (name?.kind !== "ident") throw notUnderstood();
  if (isPunct(tokens[at + 1], "=")) {
    if (attributes.has(name.text)) throw notUnderstood();
    const end = expressionEnd(tokens, at + 2);
    attributes.set(name.text, readAttribute(tokens, at + 2, end));
    return end;
  }
  const labels = readLabels(tokens, at + 1);
  const body = readBody(tokens, at + labels.length + 2, depth + 1);
  if (!isPunct(tokens[body.next], "}")) throw notUnderstood();
  blocks.push({ type: name.text, labels, attributes: body.attributes, blocks: body.blocks });
  return body.next + 1;
}

function readBody(tokens: readonly Token[], from: number, depth: number): Body {
  if (depth > MAX_DEPTH) throw notUnderstood();
  const attributes = new Map<string, Attribute>();
  const blocks: Block[] = [];
  let at = from;
  for (;;) {
    while (tokens[at]?.kind === "newline") at += 1;
    const first = tokens[at];
    if (first === undefined || isPunct(first, "}")) return { attributes, blocks, next: at };
    at = readItem(tokens, at, depth, attributes, blocks);
    const after = tokens[at];
    if (after !== undefined && after.kind !== "newline" && !isPunct(after, "}")) {
      throw notUnderstood();
    }
  }
}

export function terraformBlocks(text: string): readonly Block[] {
  const tokens = terraformTokens(text);
  const { attributes, blocks, next } = readBody(tokens, 0, 0);
  if (next !== tokens.length || attributes.size > 0) throw notUnderstood();
  return blocks;
}
