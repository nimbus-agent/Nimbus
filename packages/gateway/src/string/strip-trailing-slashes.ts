export function stripTrailingSlashes(input: string): string {
  let s = input.trim();
  while (s.endsWith("/")) {
    s = s.slice(0, -1);
  }
  return s;
}

const SLASH = 47;

/**
 * `input` without its trailing `/` run. A scan from the end, not `/\/+$/`: that expression retries from every
 * slash of a long run in the middle of the string, which is quadratic.
 */
export function dropTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input.codePointAt(end - 1) === SLASH) end--;
  return input.slice(0, end);
}

/** `input` without its leading and trailing `/` runs (the linear form of `/^\/+|\/+$/g`). */
export function dropEdgeSlashes(input: string): string {
  let start = 0;
  while (start < input.length && input.codePointAt(start) === SLASH) start++;
  return dropTrailingSlashes(input.slice(start));
}

/**
 * Drops ONE trailing `/`, so a base URL configured as `https://host/` still builds `https://host/path`
 * rather than `https://host//path`. Not {@link stripTrailingSlashes}: that would change the URL that a
 * connector builds from a base URL ending in `//`.
 */
export function trimTrailingSlash(s: string): string {
  return s.endsWith("/") ? s.slice(0, -1) : s;
}
