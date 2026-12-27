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
}

function codeAt(scan: Scan, at: number): Token | null {
  const close = scan.text.indexOf("`", at + 1);
  if (close <= at + 1) {
    return null;
  }
  return {
    end: close + 1,
    spans: [{ ...scan.style, text: scan.text.slice(at + 1, close), code: true }],
  };
}

function linkAt(scan: Scan, at: number): Token | null {
  if (scan.dead.has("[")) {
    return null;
  }
  const middle = scan.text.indexOf("](", at + 1);
  const close = middle === -1 ? -1 : scan.text.indexOf(")", middle + 2);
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

/** The closing marker: not after a space, and for `*` not a part of `**`. */
function closerAt(text: string, marker: string, from: number): number {
  for (let at = text.indexOf(marker, from); at !== -1; at = text.indexOf(marker, at + 1)) {
    const lone = marker.length === 2 || (text[at - 1] !== "*" && text[at + 1] !== "*");
    if (lone && text[at - 1] !== " ") {
      return at;
    }
  }
  return -1;
}

function emphasisAt(scan: Scan, at: number): Token | null {
  const marker = scan.text.startsWith("**", at) ? "**" : "*";
  const first = scan.text[at + marker.length];
  if (first === undefined || first === " " || first === "*" || scan.dead.has(marker)) {
    return null;
  }
  const close = closerAt(scan.text, marker, at + marker.length + 1);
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
  return ch === "*" ? emphasisAt(scan, at) : null;
}

function inline(text: string, style: Style): Span[] {
  const scan: Scan = { text, style, dead: new Set() };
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
      // `**` without a partner stays two characters of text, not the start of an italic.
      at += text.startsWith("**", at) ? 2 : 1;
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
