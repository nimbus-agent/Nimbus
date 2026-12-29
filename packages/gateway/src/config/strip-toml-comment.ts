/** A TOML line without its comment. A `#` inside a quoted value counts as one too: callers read plain values. */
export function stripTomlComment(line: string): string {
  const hash = line.indexOf("#");
  return hash < 0 ? line : line.slice(0, hash);
}
