import {
  embeddedIpv4,
  type Hextets,
  parseIpv4,
  parseIpv6,
  zerosThrough,
} from "../util/ip-address.ts";
import { ToolgenError } from "./toolgen-types.ts";

/**
 * Headers a generated tool may NOT set. The broker attaches credentials itself (spec § 6.3); a tool
 * that could set its own `Authorization` could attach a secret obtained some other way to a host of
 * its choosing. `Cookie` is here for the same reason — it is an auth header wearing a different name.
 *
 * Lowercase, because header names are case-insensitive and the caller lowercases before lookup.
 */
export const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
]);

/**
 * `https:` only in PR 1. Plain `http:` is refused rather than warned about: a generated tool's
 * traffic carries an owner's credential, and the local-dev escape hatch that would relax this is a
 * deliberate deferral (spec § 13), not an oversight.
 */
export function assertAllowedScheme(url: URL): void {
  if (url.protocol !== "https:") {
    throw new ToolgenError(
      "ERR_TOOLGEN_HOST_NOT_ALLOWED",
      `refusing ${url.protocol} — generated tools may reach https only`,
    );
  }
}

function isForbiddenIpv4(v4: readonly number[]): boolean {
  const [a, b] = v4 as [number, number, number, number];
  if (a === 127 || a === 0) return true; // loopback + unspecified
  if (a === 10) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 — 172.16/12, NOT all of 172
  if (a === 169 && b === 254) return true; // link-local, incl. 169.254.169.254 cloud metadata
  return false;
}

/**
 * The IPv6 half. Three forms EMBED an IPv4 address in their low 32 bits, and all three are judged
 * on what a caller actually reaches — the embedded address — rather than on the wrapper.
 */
function isForbiddenIpv6(h: Hextets): boolean {
  if (zerosThrough(h, 7) && h[7] === 0) return true; // unspecified `::`
  if (zerosThrough(h, 7) && h[7] === 1) return true; // loopback `::1`
  if ((h[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10 (fe80–febf)
  if ((h[0] & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7

  // IPv4-mapped `::ffff:x.x.x.x`.
  if (zerosThrough(h, 5) && h[5] === 0xffff) return isForbiddenAddress(embeddedIpv4(h));
  // IPv4-compatible `::x.x.x.x` — everything above already matched what it could.
  if (zerosThrough(h, 6)) return isForbiddenAddress(embeddedIpv4(h));

  // NAT64 well-known prefix `64:ff9b::/96` (RFC 6052 § 2.1) → h[0]=0x0064, h[1]=0xff9b, h[2..5]=0,
  // with the translated IPv4 in the low 32 bits. The prefix itself is NOT a private range — it is a
  // real, routable prefix a NAT64 gateway assigns — so nothing above catches it, and without this
  // branch `64:ff9b::a9fe:a9fe` reaches the cloud metadata endpoint through a translating gateway
  // while every check upstream reports the destination as public.
  //
  // `util/ip-address.ts`'s `classifyAddress` sees through this shape too; this is the same policy
  // over the same shared hextet parser. Stated bound, matching safe-fetch rather than widening
  // past it: RFC 6052 also permits network-specific prefixes (/32 … /64), which are not recognised
  // here because they are not identifiable from the address alone.
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isForbiddenAddress(embeddedIpv4(h));
  }

  return false;
}

/**
 * Addresses the broker refuses EVEN WHEN THE OWNER APPROVED THE HOST — the one place this design
 * overrides an owner approval, and deliberately.
 *
 * Spec § 4.3's whole argument is that the sandboxed tool cannot reach the Gateway's own IPC socket
 * or `127.0.0.1` HTTP API (the I13 write surface, the `agents` and `resolve` token scopes). A
 * broker that proxied it there would hand back exactly the reach the empty network set took away.
 * I33 names the same target for the same reason.
 *
 * Called on the RESOLVED address, never the hostname: a name that resolves to `127.0.0.1` defeats
 * a hostname check completely.
 */
export function isForbiddenAddress(ip: string): boolean {
  const v4 = parseIpv4(ip);
  if (v4 !== null) return isForbiddenIpv4(v4);
  const h = parseIpv6(ip);
  // An unparseable string is not an address we can judge.
  return h === null ? false : isForbiddenIpv6(h);
}
