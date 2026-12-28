// What a value the owner stored (a URL or a host) adds to a connector's network list, and where a
// stored value that cannot be used is reported.

import { validateAndNormalizePermissions } from "@nimbus-dev/registry-format";
import pino from "pino";
import { scrubbedPino } from "../../platform/gateway-log-file.ts";

// To stderr: a stdout line in a process with an MCP stdio channel corrupts it. See sandbox/linux.ts.
const log = scrubbedPino(
  { name: "connector-manifests", level: process.env["NIMBUS_LOG_LEVEL"] ?? "warn" },
  pino.destination(2),
);

/**
 * Where a refused or ignored stored value is reported. An object so a test can observe it; every
 * message carries the service id and never the value, which came from the Vault.
 */
export const manifestRefusals = {
  warn(fields: Record<string, unknown>, message: string): void {
    log.warn(fields, message);
  },
};

/**
 * The network-grant entry for a configured service URL: `host`, or `host:port` when the port is
 * not 443 (a bare entry means 443, see `parseNetworkEntry`). A plain-http URL with no port is
 * `host:80`, never a bare host, because a bare host would grant the wrong port. One trailing dot
 * (the fully-qualified form) is the same name and is dropped. IPv6 literals and hostless URLs
 * return null, so no network is granted for them.
 */
export function networkEntryFromUrl(input: string): string | null {
  try {
    const url = new URL(input.trim());
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (host === "" || host.startsWith("[")) return null;
    const defaultPort = url.protocol === "http:" ? "80" : "443";
    const port = url.port === "" ? defaultPort : url.port;
    return port === "443" ? host : `${host}:${port}`;
  } catch {
    return null;
  }
}

/**
 * The network entries (none or one) for a URL the owner stored for `serviceId`, labelled as the
 * owner's by the caller. An empty value means the connector uses its fixed vendor host and adds
 * nothing. A non-empty value that yields no entry (an IPv6 literal, a hostless or unparseable URL)
 * is reported, by service and never by value, because otherwise the connector loses its network
 * with no trace.
 */
export function storedUrlHosts(serviceId: string, url: string): string[] {
  if (url.trim() === "") return [];
  const host = networkEntryFromUrl(url);
  if (host !== null) return [host];
  manifestRefusals.warn(
    { serviceId },
    "a stored URL yielded no network entry, so the connector is granted no network for it",
  );
  return [];
}

/** One trailing dot on the host part of a `host` or `host:port` entry: the same name. */
export function withoutTrailingDot(entry: string): string {
  return entry.replace(/\.(:\d+)?$/, "$1");
}

/**
 * A region the connector will not use. Callers fall back (or drop the host); this says so.
 */
export function warnRegionRefused(serviceId: string): void {
  manifestRefusals.warn(
    { serviceId },
    "a stored region is not a valid region name and was ignored",
  );
}

/**
 * A stored Atlassian site URL as the Jira and Confluence connectors will read it: they accept one
 * with no scheme and assume https, and `networkEntryFromUrl` alone would return null for it.
 */
export function siteUrlWithScheme(input: string): string {
  const trimmed = input.trim();
  return trimmed.startsWith("http") ? trimmed : `https://${trimmed}`;
}

/**
 * The rule an extension's own manifest is held to (an RFC 1123 hostname, and a port in range), plus
 * an underscore in a label, for run-time entries only. A self-hosted name such as `my_jenkins` works
 * today and must keep working. Swapping `_` for a letter before the shared check changes nothing
 * else: every other character still meets the shared rule, so `"`, whitespace and the rest stay
 * refused, and an underscore in a port still fails as non-numeric.
 */
export function isValidRuntimeEntry(entry: string): boolean {
  try {
    validateAndNormalizePermissions({ network: [entry.replaceAll("_", "a")] });
    return true;
  } catch {
    return false;
  }
}

export function warnDroppedEntries(fields: {
  readonly serviceId: string;
  readonly dropped: number;
}): void {
  log.warn(fields, "ignored a stored host that is not a valid hostname");
}
