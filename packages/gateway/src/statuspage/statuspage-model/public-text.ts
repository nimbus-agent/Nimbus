/** What of an indexed string may appear on a public page: scrubbed text, names, short refs and safe links. */

/**
 * A maximal run of characters that can belong to an e-mail address. One greedy class and nothing after
 * it, so the scan is linear (an `x+@y+` pattern backtracks quadratically over a long run with no `@`).
 */
const ADDRESS_RUN = /[^\s<>()"',;:]+/g;
const URL_LIKE = /\b(?:https?|ftp):\/\/\S+/gi;

/** True when the run holds an `@` with at least one character on each side, i.e. it reads as an address. */
function looksLikeAddress(run: string): boolean {
  const at = run.indexOf("@", 1);
  return at !== -1 && at < run.length - 1;
}

/** Removes e-mail addresses and (unless `keepUrls`) URLs from an index string, flattens it and caps it. */
export function scrubPublicText(raw: string, max: number, keepUrls = false): string {
  let s = raw.replaceAll(ADDRESS_RUN, (run) => (looksLikeAddress(run) ? "[redacted]" : run));
  if (!keepUrls) s = s.replaceAll(URL_LIKE, "[link removed]");
  s = s.replaceAll(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function publicName(raw: string | null): string | null {
  if (raw === null) return null;
  const s = scrubPublicText(raw, 80);
  return s === "" ? null : s;
}

/** A display name only: null when the value is, or contains, an e-mail address. */
export function personName(raw: string): string | null {
  if (raw.includes("@")) return null;
  return publicName(raw);
}

export function shortRef(raw: string): string {
  const tail = raw.slice(raw.lastIndexOf(":") + 1);
  return tail.replaceAll(/[^A-Za-z0-9_-]/g, "").slice(0, 16);
}

export function safeHttpUrl(url: string | null): string | undefined {
  if (url === null) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export function norm(s: string): string {
  return s.trim().toLowerCase();
}
