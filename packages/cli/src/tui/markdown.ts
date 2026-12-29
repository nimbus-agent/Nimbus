/** One block of an answer as lines of styled spans. Anything unknown is shown as it was written. */
import { displayText } from "../lib/display-text.ts";
import { closesFence, fenceOpening } from "./blocks.ts";

export interface Span {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly code?: boolean;
  readonly dim?: boolean;
}

export type Line = readonly Span[];

type Style = Omit<Span, "text">;

interface Token {
  /** Where the token ends in the line. */
  readonly end: number;
  readonly spans: Span[];
}

interface Scan {
  readonly text: string;
  readonly style: Style;
  /** Markers found to have no partner further on: a long line is searched once for each. */
  readonly dead: Set<string>;
  /** Where each searched text stands next, or -1: the scan only goes forward. */
  readonly next: Map<string, number>;
}

function nextOf(scan: Scan, wanted: string, from: number): number {
  const known = scan.next.get(wanted);
  if (known !== undefined && (known === -1 || known >= from)) {
    return known;
  }
  const at = scan.text.indexOf(wanted, from);
  scan.next.set(wanted, at);
  return at;
}

/** How many backticks stand at `at`. */
function ticksAt(text: string, at: number): number {
  let end = at;
  while (text.charAt(end) === "`") {
    end += 1;
  }
  return end - at;
}

/** Where the closing backticks of the code opened at `at` start: a run of the same length. */
function codeClose(scan: Scan, at: number, ticks: number): number {
  const marker = "`".repeat(ticks);
  if (scan.dead.has(marker)) {
    return -1;
  }
  let from = at + ticks;
  for (let run = scan.text.indexOf("`", from); run !== -1; run = scan.text.indexOf("`", from)) {
    const length = ticksAt(scan.text, run);
    if (length === ticks) {
      return run;
    }
    from = run + length;
  }
  scan.dead.add(marker);
  return -1;
}

/** One space on each side is not part of the code: it lets the code start with a backtick. */
function codeText(raw: string): string {
  const padded = raw.startsWith(" ") && raw.endsWith(" ") && raw.trim() !== "";
  return padded ? raw.slice(1, -1) : raw;
}

function codeAt(scan: Scan, at: number): Token | null {
  const ticks = ticksAt(scan.text, at);
  const close = codeClose(scan, at, ticks);
  if (close === -1) {
    return null;
  }
  return {
    end: close + ticks,
    spans: [{ ...scan.style, text: codeText(scan.text.slice(at + ticks, close)), code: true }],
  };
}

function linkAt(scan: Scan, at: number): Token | null {
  if (scan.dead.has("[")) {
    return null;
  }
  const middle = nextOf(scan, "](", at + 1);
  const close = middle === -1 ? -1 : nextOf(scan, ")", middle + 2);
  if (close === -1) {
    scan.dead.add("[");
    return null;
  }
  const label = scan.text.slice(at + 1, middle);
  if (label.includes("[") || label.includes("]")) {
    return null;
  }
  const url = scan.text.slice(middle + 2, close);
  return {
    end: close + 1,
    spans: [...inline(label, scan.style), { ...scan.style, text: ` (${url})` }],
  };
}

/** `_` marks only whole words, so that a name such as `my_file_name` stays as it is. */
function opensUnderscore(text: string, at: number): boolean {
  return (at === 0 || /[\s("'*]/u.test(text[at - 1] ?? "")) && text[at + 1] !== "_";
}

/** Not after a space, for `*` not a part of `**`, and for `_` at the end of a word, address or path. */
function closes(text: string, marker: string, at: number): boolean {
  if (marker === "_") {
    return (
      text[at] === "_" &&
      !/[\s_]/u.test(text[at - 1] ?? "") &&
      !/[\p{L}\p{N}_@/\\]/u.test(text[at + 1] ?? "")
    );
  }
  const lone = marker.length === 2 || (text[at - 1] !== "*" && text[at + 1] !== "*");
  return lone && text[at - 1] !== " " && text.startsWith(marker, at);
}

/** Where the text goes on after the backticks at `at`, with the code they open if they do. */
function afterTicks(scan: Scan, at: number): number {
  const ticks = ticksAt(scan.text, at);
  const close = codeClose(scan, at, ticks);
  return (close === -1 ? at : close) + ticks;
}

/** The closing marker; one inside code is text. */
function closerAt(scan: Scan, marker: string, from: number): number {
  let at = from;
  while (at < scan.text.length) {
    if (scan.text[at] === "`") {
      at = afterTicks(scan, at);
    } else if (closes(scan.text, marker, at)) {
      return at;
    } else {
      at += 1;
    }
  }
  return -1;
}

function emphasisAt(scan: Scan, at: number): Token | null {
  const single = scan.text[at] === "_" ? "_" : "*";
  const marker = scan.text.startsWith("**", at) ? "**" : single;
  const first = scan.text[at + marker.length];
  if (
    first === undefined ||
    first === " " ||
    (first === "*" && single === "*") ||
    scan.dead.has(marker)
  ) {
    return null;
  }
  const close = closerAt(scan, marker, at + marker.length);
  if (close === -1) {
    scan.dead.add(marker);
    return null;
  }
  const style: Style = marker === "**" ? { bold: true } : { italic: true };
  return {
    end: close + marker.length,
    spans: inline(scan.text.slice(at + marker.length, close), { ...scan.style, ...style }),
  };
}

function tokenAt(scan: Scan, at: number): Token | null {
  const ch = scan.text[at];
  if (ch === "`") {
    return codeAt(scan, at);
  }
  if (ch === "[") {
    return linkAt(scan, at);
  }
  const opens = ch === "*" || (ch === "_" && opensUnderscore(scan.text, at));
  return opens ? emphasisAt(scan, at) : null;
}

/** How much text a marker without a partner is: `**` and a run of backticks stay whole. */
function unpaired(text: string, at: number): number {
  return text.startsWith("**", at) ? 2 : Math.max(1, ticksAt(text, at));
}

function inline(text: string, style: Style): Span[] {
  const scan: Scan = { text, style, dead: new Set(), next: new Map() };
  const spans: Span[] = [];
  let plain = 0;
  let at = 0;
  const addPlain = (end: number): void => {
    if (end > plain) {
      spans.push({ ...style, text: text.slice(plain, end) });
    }
  };
  while (at < text.length) {
    const token = tokenAt(scan, at);
    if (token === null) {
      at += unpaired(text, at);
      continue;
    }
    addPlain(at);
    spans.push(...token.spans);
    at = token.end;
    plain = at;
  }
  addPlain(text.length);
  return spans;
}

const HEADING = /^ {0,3}#{1,6}[ \t]+(\S.*)$/u;
const ITEM = /^( *)([-*]|\d{1,9}[.)]) +(\S.*)$/u;
const QUOTE = /^ {0,3}> ?(.*)$/u;

/** A line outside a code fence. */
function proseLine(line: string): Line {
  // A table is shown as it was written.
  if (line.trimStart().startsWith("|")) {
    return [{ text: line }];
  }
  const heading = HEADING.exec(line);
  if (heading !== null) {
    return inline(heading[1] ?? "", { bold: true });
  }
  const item = ITEM.exec(line);
  if (item !== null) {
    const [, indent = "", marker = "", rest = ""] = item;
    const bullet = marker === "-" || marker === "*" ? "•" : marker;
    return [{ text: `${indent}${bullet} ` }, ...inline(rest, {})];
  }
  const quote = QUOTE.exec(line);
  if (quote !== null) {
    return [{ text: "│ ", dim: true }, ...inline(quote[1] ?? "", {})];
  }
  return inline(line, {});
}

/** `openFence` is the fence open at the start of the block; fence lines themselves are not shown. */
export function renderMarkdown(block: string, openFence: string | null): Line[] {
  const lines: Line[] = [];
  let fence = openFence;
  for (const line of displayText(block).split("\n")) {
    if (fence !== null) {
      if (closesFence(line, fence)) {
        fence = null;
      } else {
        lines.push([{ text: `  ${line}`, dim: true }]);
      }
      continue;
    }
    fence = fenceOpening(line);
    if (fence === null) {
      lines.push(proseLine(line));
    }
  }
  return lines;
}
