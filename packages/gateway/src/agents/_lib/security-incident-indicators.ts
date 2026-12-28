// Addresses, links and SHA-256 hashes in the text of an incident (Phase 12 Wave 3). Pure. SHA-1 and MD5 are left out
// because commit ids look the same, and bare domains because file names do.
import { isIP } from "node:net";

import { compareCodeUnits } from "../../security/findings/normalize.ts";
import { isPrivateAddress } from "../../util/safe-fetch.ts";
import type {
  IndicatorKind,
  IndicatorRow,
  SecurityIncidentSource,
} from "./security-incident-types.ts";

const URL_MAX = 2048;
const LINKS = /\bh(?:tt|xx)ps?:\/\/(?:\[[0-9a-f:.]{2,45}\])?[^\s<>"'`()[\]{}|\\^\p{C}]*/giu;
const V4 = /(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?!\w|\.\d)/g;
/** Also right behind a label, as in `ip:2001:db8::1`: a word with a letter that no address has. */
const V6 = /(?:(?<![\w:.])|(?<=[g-z_]\w{0,15}:))[0-9a-f:]{2,39}(?![\w:]|\.\d)/gi;
const SHA256 = /(?<![0-9a-z])[0-9a-f]{64}(?![0-9a-z])/gi;
const EMAIL = /(?<![\w.+'-])[\w.+'-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}/g;

export interface Indicator {
  readonly kind: IndicatorKind;
  readonly value: string;
}

const bare = (host: string): string => host.replace(/^\[|\]$/g, "");

const SENTENCE_MARKS = ".,;:!?";

/** Without the marks of the sentence at its end. A loop: `/[.,;:!?]+$/` backtracks over a long run of marks. */
function withoutEndMarks(text: string): string {
  let end = text.length;
  while (end > 0 && SENTENCE_MARKS.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function linkOf(raw: string): URL | null {
  const text = withoutEndMarks(raw.replace(/^hxxp/i, "http"));
  if (text.length > URL_MAX || !URL.canParse(text)) return null;
  const link = new URL(text);
  // A name and password in a link are not an indicator, and may be somebody's.
  link.username = "";
  link.password = "";
  return link;
}

/** Every indicator in `text`, repeats included. A link's own numeric host counts as an address too. */
export function indicatorsIn(text: string): Indicator[] {
  const plain = text.replaceAll("[.]", ".").replaceAll("[:]", ":");
  const out: Indicator[] = [];
  const add = (kind: IndicatorKind, value: string): void => {
    out.push({ kind, value });
  };
  const rest = plain.replace(LINKS, (raw) => {
    const link = linkOf(raw);
    if (link === null) return raw;
    add("url", link.href);
    if (isIP(bare(link.hostname)) !== 0) add("ip", bare(link.hostname));
    return " ";
  });
  for (const [ip] of rest.matchAll(V4)) if (isIP(ip) === 4) add("ip", ip);
  // `a::b` in code is a valid address too, so one without a digit is not taken.
  for (const [match] of rest.matchAll(V6)) {
    // The colon of the sentence: `2001:db8::1: denied`.
    const ip = match.replace(/(?<!:):$/, "");
    if (isIP(ip) === 6 && /\d/.test(ip)) add("ip", canonicalIp(ip));
  }
  for (const [hash] of rest.matchAll(SHA256)) add("sha256", hash.toLowerCase());
  return out;
}

/** One spelling per address: IPv6 can be written in several ways. */
export function canonicalIp(ip: string): string {
  return isIP(ip) === 6 && URL.canParse(`http://[${ip}]/`)
    ? bare(new URL(`http://[${ip}]/`).hostname)
    : ip;
}

/** The e-mail addresses in `text`, lower-cased. */
export function emailsIn(text: string): Set<string> {
  return new Set([...text.matchAll(EMAIL)].map(([m]) => m.replace(/^'+/, "").toLowerCase()));
}

/** Counts sightings, the most often seen first. */
export class IndicatorTally {
  readonly #rows = new Map<
    string,
    { row: Indicator; count: number; seenIn: Set<SecurityIncidentSource> }
  >();

  add(indicator: Indicator, source: SecurityIncidentSource): void {
    const key = `${indicator.kind} ${indicator.value}`;
    const known = this.#rows.get(key) ?? { row: indicator, count: 0, seenIn: new Set() };
    known.count += 1;
    known.seenIn.add(source);
    this.#rows.set(key, known);
  }

  /** `internal`: private, loopback and reserved addresses. `external`: everything else. */
  split(): { external: IndicatorRow[]; internal: IndicatorRow[] } {
    const rows = [...this.#rows.values()]
      .map((r) => ({ ...r.row, count: r.count, seenIn: [...r.seenIn].sort(compareCodeUnits) }))
      .sort((a, b) => b.count - a.count || compareCodeUnits(a.value, b.value));
    const inside = (r: IndicatorRow): boolean => r.kind === "ip" && isPrivateAddress(r.value);
    return { external: rows.filter((r) => !inside(r)), internal: rows.filter(inside) };
  }
}

/** No program makes a live link of an address that is in the text. */
export const withoutLiveLinks = (text: string): string => text.replace(/http(?=s?:\/\/)/gi, "hxxp");

/** Written so that no program makes a live link of it: `hxxps://evil[.]example/x`, `203[.]0[.]113[.]9`. */
export function defanged({ kind, value }: Indicator): string {
  if (kind === "sha256") return value;
  if (kind === "ip") {
    return value.includes(":") ? value.replace(":", "[:]") : value.replaceAll(".", "[.]");
  }
  const { protocol, host, pathname, search, hash } = new URL(value);
  const cut = host.includes(".") ? host.replaceAll(".", "[.]") : host.replace(":", "[:]");
  const tail = withoutLiveLinks(`${pathname}${search}${hash}`);
  return `hxxp${protocol.slice(4)}//${cut}${tail}`;
}
