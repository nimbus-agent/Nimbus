export function stripTrailingSlashes(input: string): string {
  let s = input.trim();
  while (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

/** `s` without its trailing `/` run. A loop, not `/\/+$/`, which backtracks quadratically on a long run of slashes. */
export function dropTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === "/") end--;
  return s.slice(0, end);
}
