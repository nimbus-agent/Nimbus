/** One staged added line the CLI sends to `guard.checkStaged`. */
export interface GuardStagedLine {
  file: string;
  line: number;
  text: string;
}

/** Consecutive added lines of one file, joined with `\n`, so a passage wrapped over lines still matches. */
export interface Block {
  file: string;
  lines: number[];
  starts: number[];
  text: string;
}

export function blocksOf(added: readonly GuardStagedLine[]): Block[] {
  const blocks: Block[] = [];
  let cur: Block | undefined;
  for (const a of added) {
    const prevLine = cur?.lines.at(-1);
    if (
      cur === undefined ||
      cur.file !== a.file ||
      prevLine === undefined ||
      a.line !== prevLine + 1
    ) {
      cur = { file: a.file, lines: [a.line], starts: [0], text: a.text };
      blocks.push(cur);
      continue;
    }
    cur.starts.push(cur.text.length + 1);
    cur.lines.push(a.line);
    cur.text = `${cur.text}\n${a.text}`;
  }
  return blocks;
}

/** The line a match starting at `offset` begins on. */
export function lineAt(block: Block, offset: number): number {
  let i = 0;
  while (
    i + 1 < block.starts.length &&
    (block.starts[i + 1] ?? Number.POSITIVE_INFINITY) <= offset
  ) {
    i += 1;
  }
  return block.lines[i] ?? block.lines[0] ?? 1;
}
