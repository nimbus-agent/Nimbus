import { findHoneytokens } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";

/** Where in the staged lines planted decoys stand (I69), reported; at most `max` places. */
export function honeytokenLines(
  added: readonly GuardStagedLine[],
  max: number,
): { file: string; line: number }[] {
  const at: { file: string; line: number }[] = [];
  for (const a of added) {
    const ids = findHoneytokens(a.text);
    reportHoneytokenHit(ids, "commit", "a staged change");
    if (ids.length > 0 && at.length < max) at.push({ file: a.file, line: a.line });
  }
  return at;
}

/** One staged added line the CLI sends to `guard.checkStaged`. */
export interface GuardStagedLine {
  file: string;
  line: number;
  text: string;
}

/** Consecutive added lines of one file, joined with `\n`, so a passage wrapped over lines still matches. */
export interface Block {
  file: string;
  firstLine: number;
  /** The offset each line starts at in `text`, in order; one entry per line. */
  starts: number[];
  text: string;
}

export function blocksOf(added: readonly GuardStagedLine[]): Block[] {
  const blocks: Block[] = [];
  let cur: Block | undefined;
  for (const a of added) {
    if (cur?.file === a.file && a.line === cur.firstLine + cur.starts.length) {
      cur.starts.push(cur.text.length + 1);
      cur.text = `${cur.text}\n${a.text}`;
    } else {
      cur = { file: a.file, firstLine: a.line, starts: [0], text: a.text };
      blocks.push(cur);
    }
  }
  return blocks;
}

/** The line a match starting at `offset` begins on: the last one that starts at or before it. */
export function lineAt(block: Block, offset: number): number {
  return block.firstLine + block.starts.findLastIndex((start) => start <= offset);
}
