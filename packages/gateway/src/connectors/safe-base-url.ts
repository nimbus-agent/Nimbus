// A user-supplied connector base URL (Jenkins, Backstage), accepted only when it is https, or http to
// this machine, and carries no userinfo, query or fragment (a credential in the URL would be stored
// and logged as a base). Pure.

import { stripTrailingSlashes } from "../string/strip-trailing-slashes.ts";

const LOOPBACK: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The base as `{ root, host }` when it is usable, else null. */
export function safeBase(raw: string): { root: string; host: string } | null {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    return null;
  }
  // `raw` too: `new URL("https://h/?").search` is "", so a bare `?` or `#` would pass the URL check.
  if (base.username !== "" || base.password !== "" || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  const ok =
    base.protocol === "https:" || (base.protocol === "http:" && LOOPBACK.has(base.hostname));
  return ok ? { root: stripTrailingSlashes(raw), host: base.host } : null;
}
