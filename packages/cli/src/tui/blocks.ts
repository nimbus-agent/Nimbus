/** Where a running answer can be cut: after a blank line outside code, and after a closed fence. */

const OPENING = /^ {0,3}(`{3,}|~{3,})/u;

/** The marker a line opens a code fence with, or `null`. */
export function fenceOpening(line: string): string | null {
  const found = OPENING.exec(line);
  const marker = found?.[1];
  if (found === null || marker === undefined) {
    return null;
  }
  // A backtick after the marker makes it code inside a line.
  const inline = marker.startsWith("`") && line.includes("`", found[0].length);
  return inline ? null : marker;
}

export function withoutLastNewlines(text: string): string {
  let end = text.length;
  while (text.charAt(end - 1) === "\n") {
    end -= 1;
  }
  return text.slice(0, end);
}

export function closesFence(line: string, fence: string): boolean {
  const marker = line.trim();
  return (
    marker.length >= fence.length &&
    line.length - line.trimStart().length <= 3 &&
    marker === (fence[0] ?? "").repeat(marker.length)
  );
}

const MARKER_ONLY = /^ {0,3}(?:`+|~+)$/u;

/** Where a last line that can still become a fence line starts; the end of the text if it cannot. */
export function unfinishedFence(text: string, openFence: string | null): number {
  const start = text.lastIndexOf("\n") + 1;
  const line = text.slice(start);
  const fence = start === 0 ? openFence : fenceAfter(text.slice(0, start - 1), openFence);
  const opens = fence === null && fenceOpening(line) !== null;
  return opens || MARKER_ONLY.test(line) ? start : text.length;
}

/** The fence open after `line`, given the one open before it. */
function fenceAfterLine(line: string, openFence: string | null): string | null {
  if (openFence === null) {
    return fenceOpening(line);
  }
  return closesFence(line, openFence) ? null : openFence;
}

/** The fence still open at the end of `text`; `openFence` is the one open at its start. */
export function fenceAfter(text: string, openFence: string | null): string | null {
  return text.split("\n").reduce((fence, line) => fenceAfterLine(line, fence), openFence);
}

export interface Block {
  readonly text: string;
  /** The fence open at the start of this block. */
  readonly openFence: string | null;
}

export interface Taken {
  readonly blocks: Block[];
  readonly rest: string;
  /** The fence open at the start of `rest`. */
  readonly openFence: string | null;
}

/** Takes the complete blocks off the front of `buffer`. Only a line with its line break counts. */
export function takeCompleteBlocks(buffer: string, openFence: string | null): Taken {
  const blocks: Block[] = [];
  let fence = openFence;
  let fenceAtStart = openFence;
  let taken = 0;
  let from = 0;
  for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n", from)) {
    const line = buffer.slice(from, end);
    const next = fenceAfterLine(line, fence);
    const closed = fence !== null && next === null;
    fence = next;
    from = end + 1;
    if (closed || (next === null && line.trim() === "")) {
      blocks.push({ text: buffer.slice(taken, end), openFence: fenceAtStart });
      taken = from;
      fenceAtStart = null;
    }
  }
  return { blocks, rest: buffer.slice(taken), openFence: fenceAtStart };
}
