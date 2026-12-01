// Phase 8 S4c: the Databricks workspace host the usage sync may send its token to. The stored `databricks.host` must be
// exactly `https://<workspace>.<cloud domain>` (a trailing `/` allowed, case ignored): no user info, port, path, query
// or fragment, even an empty one that URL parsing would silently drop, and a hostname of RFC 1123 labels under one of
// the three public Databricks domains. Anything else (private link, custom, sovereign-cloud hosts) is refused, and the
// caller records the refusal under a fixed key, never the stored value.

const DOMAINS = [".cloud.databricks.com", ".azuredatabricks.net", ".gcp.databricks.com"] as const;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Keeps `billing_account_id` (the hostname) under the cost-line table's 256-character check. */
const MAX_HOSTNAME = 248;

export type DatabricksHost = { readonly hostname: string; readonly origin: string };

export function databricksHost(raw: string): DatabricksHost | null {
  const text = raw.trim().toLowerCase();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const hostname = url.hostname;
  const origin = `https://${hostname}`;
  // The raw string must BE the origin: URL parsing drops an empty `?`, `#` or `@`, and `:443`.
  if (text !== origin && text !== `${origin}/`) return null;
  if (url.protocol !== "https:" || hostname.length > MAX_HOSTNAME) return null;
  const domain = DOMAINS.find((d) => hostname.endsWith(d));
  if (domain === undefined) return null;
  const labels = hostname.slice(0, -domain.length).split(".");
  if (!labels.every((l) => LABEL_RE.test(l))) return null;
  return { hostname, origin };
}
