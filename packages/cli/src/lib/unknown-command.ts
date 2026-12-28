/**
 * What `nimbus <typo>` prints. It used to print "Unknown command" and then all of `nimbus help`,
 * over two hundred lines, so the one line that said what was wrong scrolled off the screen.
 */

/**
 * Edit distance between two short words: an insert, a delete, a replace, or two neighbouring
 * letters swapped (`stpo` for `stop`, the commonest slip of all) each count one.
 */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const replace = (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      let best = Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, replace);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (before[j - 2] ?? 0) + 1);
      }
      row.push(best);
    }
    before = prev;
    prev = row;
  }
  return prev[b.length] ?? 0;
}

/**
 * The known commands close enough to `typed` to be what was meant: those it is the start of, then
 * those within two edits (one for a word of four letters or fewer), nearest first, three at most.
 */
export function nearCommands(typed: string, known: readonly string[]): string[] {
  const word = typed.toLowerCase();
  if (word === "") return [];
  const limit = word.length <= 4 ? 1 : 2;
  const scored: Array<{ name: string; score: number }> = [];
  for (const name of known) {
    if (name.startsWith(word)) scored.push({ name, score: 0 });
    else {
      const d = distance(word, name);
      if (d <= limit) scored.push({ name, score: d });
    }
  }
  scored.sort((x, y) => x.score - y.score || x.name.localeCompare(y.name));
  return scored.slice(0, 3).map((s) => s.name);
}

export function unknownCommandText(typed: string, known: readonly string[]): string {
  const near = nearCommands(typed, known);
  const lines = [`Unknown command: ${typed}`];
  if (near.length > 0) {
    const commands = near.map((n) => `nimbus ${n}`).join(", ");
    lines.push(`Did you mean: ${commands}?`);
  }
  lines.push("Run `nimbus help` for the list of commands.");
  return lines.join("\n");
}
