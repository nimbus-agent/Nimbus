import { isIP } from "node:net";
import { resolve } from "node:path";
import { classifyAddress } from "../util/ip-address.ts";
import { unbracketHost } from "../util/safe-fetch.ts";
import {
  getLayeredConfig,
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import { parseStrictStringList } from "./strict-string-list.ts";
import { isTableHeader, splitKeyValue, stripComment } from "./toml-primitives.ts";

/**
 * `[clips]` - the owner's list of private hosts a PDF clip download may reach (`pdf_hosts`).
 * Security-sensitive: an unlisted host must resolve to public addresses only, so this list is
 * the one way a download reaches an intranet host. Each entry is normalised at load time
 * (punycode, lower case, one trailing dot stripped, IPv6 unbracketed, an explicit port kept as
 * written) and a bad entry is dropped with a reason; the rest are kept. Only the exact
 * `[clips]` header opens the table.
 */
export interface PdfHostEntry {
  readonly host: string;
  readonly port?: number;
}

export interface NimbusClipsToml {
  readonly pdfHosts: readonly PdfHostEntry[];
}

const BAD_LIST = "[clips].pdf_hosts must be a list of at most 64 quoted host names; ignoring it";

// The port is read from the entry's own text: `URL.port` drops a default port, and `host:443`
// must list port 443 only, never also http on 80.
const HOST_PORT = /^(\[[^\]]*\]|[^:]+)(?::(\d{1,5}))?$/;

function reject(reason: string): { readonly reject: string } {
  return { reject: reason };
}

function parseHostAndPort(
  raw: string,
): { readonly hostPart: string; readonly port: number | undefined } | { readonly reject: string } {
  const text = raw.trim();
  if (text === "") return reject("empty host");
  // A backslash is a path separator to the URL parser, so `host\path` would list `host`.
  if (/[/?#\\]/.test(text)) return reject("has a path, query or fragment");
  if (text.includes("@")) return reject("has userinfo");
  if (text.includes("*")) return reject("has a wildcard");
  const m = HOST_PORT.exec(text);
  const hostPart = m?.[1];
  if (m === null || hostPart === undefined) return reject("bad port");
  const portText = m[2];
  const port = portText === undefined ? undefined : Number(portText);
  if (port !== undefined && (port < 1 || port > 65535)) return reject("bad port");
  return { hostPart, port };
}

function validateNormalisedHost(
  hostPart: string,
  rawHostname: string,
): { readonly host: string } | { readonly reject: string } {
  const hostname = rawHostname.endsWith(".") ? rawHostname.slice(0, -1) : rawHostname;
  if (hostname === "") return reject("empty host");
  const written = hostPart.endsWith(".") ? hostPart.slice(0, -1) : hostPart;
  // The URL parser turns `2130706433`, `0177.0.0.1`, `0x7f000001` and `127.1` into dotted form;
  // the owner wrote something other than what would be matched.
  if (isIP(hostname) === 4 && hostname !== written) {
    return reject("IPv4 literal not in dotted-decimal form");
  }
  const host = unbracketHost(hostname);
  if (isIP(host) !== 0) {
    const cls = classifyAddress(host);
    if (cls === "public") return reject("public IP literal needs no listing");
    if (cls === "local") return reject("local IP literal can never be listed");
  }
  return { host };
}

/** One `pdf_hosts` entry, normalised for exact matching, or the reason it is refused. */
export function normalisePdfHostEntry(raw: string): PdfHostEntry | { readonly reject: string } {
  const parsed = parseHostAndPort(raw);
  if ("reject" in parsed) return parsed;
  let hostname: string;
  try {
    hostname = new URL(`https://${parsed.hostPart}`).hostname;
  } catch {
    return reject(
      parsed.hostPart.replace(/^\[|\]$/g, "").trim() === "" ? "empty host" : "bad port",
    );
  }
  const checked = validateNormalisedHost(parsed.hostPart, hostname);
  if ("reject" in checked) return checked;
  return parsed.port === undefined
    ? { host: checked.host }
    : { host: checked.host, port: parsed.port };
}

/** Why `parseStrictStringList` refused the whole list, in the owner's terms. */
function badListReason(valRaw: string): string {
  const t = valRaw.trim();
  if (!t.startsWith("[")) return "it is not a [ ... ] list";
  if (!t.endsWith("]"))
    return "the list is not closed on the same line (multi-line arrays are not read)";
  if (t.slice(1, -1).split(",").length > 64) return "it has more than 64 entries";
  return "every entry must be a double-quoted host name, with no trailing comma";
}

/** Per-entry and whole-list rejects, each as a reason the owner can act on. */
interface PdfHostsRejectSinks {
  readonly onReject: ((entry: string, reason: string) => void) | undefined;
  readonly onBadList: ((reason: string) => void) | undefined;
}

function parsePdfHosts(
  valRaw: string,
  onFallback: SectionFallbackSink | undefined,
  sinks: PdfHostsRejectSinks,
): readonly PdfHostEntry[] {
  if (/^\[\s*\]$/.test(valRaw.trim())) return [];
  const list = parseStrictStringList(valRaw, () => true);
  if (list === undefined) {
    onFallback?.(BAD_LIST);
    sinks.onBadList?.(badListReason(valRaw));
    return [];
  }
  const hosts: PdfHostEntry[] = [];
  const rejects: string[] = [];
  for (const entry of list) {
    const r = normalisePdfHostEntry(entry);
    if ("reject" in r) {
      sinks.onReject?.(entry, r.reject);
      rejects.push(`"${entry}" (${r.reject})`);
    } else {
      hosts.push(Object.freeze(r));
    }
  }
  if (rejects.length > 0) {
    onFallback?.(`[clips].pdf_hosts: ignoring ${rejects.join("; ")}`);
  }
  return hosts;
}

export function parseNimbusTomlClips(
  source: string,
  onFallback?: SectionFallbackSink,
  onReject?: (entry: string, reason: string) => void,
  onBadList?: (reason: string) => void,
): NimbusClipsToml {
  let pdfHosts: readonly PdfHostEntry[] = [];
  let inSection = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[clips]";
      continue;
    }
    if (!inSection || trimmed === "") continue;
    const kv = splitKeyValue(trimmed);
    if (kv?.key !== "pdf_hosts") continue;
    pdfHosts = parsePdfHosts(kv.valRaw, onFallback, { onReject, onBadList });
  }
  return Object.freeze({ pdfHosts: Object.freeze([...pdfHosts]) });
}

/** The snapshot version each config dir last warned for, so a reject is logged once per edit. */
const warnedVersion = new Map<string, number>();

/**
 * `[clips]` over the layered snapshot (packs, base, active profile). Rejects — per entry, or the
 * whole list when it is malformed — are recorded as the section's fallback on every load (so
 * `nimbus config explain` shows them) and passed to `warn` only when the snapshot version changed
 * since the last warning for this dir.
 */
export function loadNimbusClipsFromConfigDir(
  configDir: string,
  warn?: (msg: string) => void,
): NimbusClipsToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return Object.freeze({ pdfHosts: Object.freeze([]) });
  const rejects: string[] = [];
  const cfg = parseNimbusTomlClips(
    raw,
    sectionFallbackSink(configDir, "clips"),
    (e, r) => rejects.push(`[clips].pdf_hosts entry "${e}" ignored: ${r}`),
    (why) =>
      rejects.push(`[clips].pdf_hosts whole list ignored, so no private host is listed: ${why}`),
  );
  if (warn !== undefined && rejects.length > 0) {
    const key = resolve(configDir);
    const version = getLayeredConfig(configDir).snapshot().version;
    if (warnedVersion.get(key) !== version) {
      warnedVersion.set(key, version);
      for (const msg of rejects) warn(msg);
    }
  }
  return cfg;
}

/**
 * Whether a request hop is listed: its host equals an entry's host exactly (no suffixes, no
 * wildcards) and either the entry has no port and the hop uses the scheme's default port, or
 * the entry's port equals the hop's. `host` is a URL hostname; IPv6 brackets are removed to
 * match the unbracketed entries. A trailing dot is not stripped here: the caller refuses it.
 */
export function isListedHop(
  hosts: readonly PdfHostEntry[],
  host: string,
  port: number,
  scheme: "http:" | "https:",
): boolean {
  const h = unbracketHost(host);
  const defaultPort = scheme === "https:" ? 443 : 80;
  return hosts.some(
    (e) => e.host === h && (e.port === undefined ? port === defaultPort : e.port === port),
  );
}
