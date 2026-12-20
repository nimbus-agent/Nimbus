/**
 * The one address parser and classifier the gateway's outbound guards share.
 *
 * {@link classifyAddress} implements the table in the clip-PDF design spec, § Address
 * classification: every address is `local` (this host or its link), `private` (a non-public
 * network or a reserved/documentation range) or `public`. IPv6 forms that embed an IPv4 address —
 * mapped, compatible, NAT64 well-known prefix, 6to4 — are judged by the IPv4 they carry, because
 * that is what a caller actually reaches.
 *
 * An unparseable string classifies as `local` (fail closed). That is a behaviour change from the
 * old `util/safe-fetch.ts` `isPrivateAddress`, which returned `false` for one.
 *
 * Stated bound: RFC 6145's IPv4-translated form `::ffff:0:0:0/96` (e.g. `::ffff:0:7f00:1`) is not
 * in the spec table and is not treated as embedding an IPv4 — it classifies by its IPv6 prefix.
 *
 * `toolgen/toolgen-address-guard.ts` uses the parsers here under its own, narrower policy.
 */

export type Hextets = readonly [number, number, number, number, number, number, number, number];

export type AddressClass = "public" | "private" | "local";

/** Strict dotted-decimal IPv4: exactly four 1–3 digit octets, each 0–255. */
export function parseIpv4(ip: string): readonly number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : Number.NaN));
  return nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? nums : null;
}

/** A hextet group is 1-4 hex digits; `Number.parseInt` then cannot exceed 0xffff, but check anyway. */
function isHextetGroup(g: string): boolean {
  return /^[0-9a-f]{1,4}$/.test(g) && Number.parseInt(g, 16) <= 0xffff;
}

/**
 * Rewrite a trailing dotted-quad (IPv4-mapped `::ffff:1.2.3.4`, IPv4-compatible `::1.2.3.4`) into
 * the two hextets it encodes, so the rest of the parser sees one uniform colon-separated form.
 * Returns the address unchanged when there is no dotted-quad, or `null` when there is one and it
 * does not parse.
 */
function expandIpv4Suffix(addr: string): string | null {
  const groups = addr.split(":");
  const lastGroup = groups.at(-1);
  if (lastGroup?.includes(".") !== true) return addr;
  const v4 = parseIpv4(lastGroup);
  if (v4 === null) return null;
  const [a, b, c, d] = v4 as [number, number, number, number];
  groups[groups.length - 1] = ((a << 8) | b).toString(16);
  groups.push(((c << 8) | d).toString(16));
  return groups.join(":");
}

/** The `::`-compressed form: validate both sides, then pad the middle back out to 8 hextets. */
function parseCompressed(addr: string): number[] | null {
  const [before, after] = addr.split("::");
  const beforeGroups = before ? before.split(":") : [];
  const afterGroups = after ? after.split(":") : [];
  // Every group must be a hextet. An empty group (`1::2:`, `:1::2`, `1:::2`) is malformed, not a
  // zero: letting it through made `Number.parseInt("", 16)` a NaN hextet that matched no prefix
  // and classified `public`.
  for (const g of [...beforeGroups, ...afterGroups]) {
    if (!isHextetGroup(g)) return null;
  }
  const beforeHex = beforeGroups.map((g) => Number.parseInt(g, 16));
  const afterHex = afterGroups.map((g) => Number.parseInt(g, 16));
  const totalGroups = beforeHex.length + afterHex.length;
  // 8 or more groups leaves `::` standing for zero hextets, which is not what it means.
  if (totalGroups >= 8) return null;
  return [...beforeHex, ...new Array(8 - totalGroups).fill(0), ...afterHex];
}

/** The uncompressed form: exactly 8 groups, every one of them a valid hextet. */
function parseFull(groups: readonly string[]): number[] | null {
  if (groups.length !== 8) return null;
  for (const g of groups) {
    if (!isHextetGroup(g)) return null;
  }
  return groups.map((g) => Number.parseInt(g, 16));
}

/**
 * Parse an IPv6 address string into an array of 8 hextets (16-bit values).
 * Handles surrounding brackets, `::` compression, full 8-group form, and trailing dotted-quad for
 * IPv4-mapped/compatible. Does NOT accept a `%zone`. Returns null if the address is malformed.
 */
export function parseIpv6(ip: string): Hextets | null {
  // Strip surrounding brackets, then fold any trailing dotted-quad into hextets.
  const addr = expandIpv4Suffix(ip.toLowerCase().replace(/^\[|\]$/g, ""));
  if (addr === null) return null;

  // More than one `::` is ambiguous about how many zero hextets each stands for.
  if ((addr.match(/::/g) ?? []).length > 1) return null;

  const hextets = addr.includes("::") ? parseCompressed(addr) : parseFull(addr.split(":"));
  if (hextets?.length !== 8) return null;
  return hextets as unknown as Hextets;
}

/** True when hextets `0 .. n-1` are all zero — the shared prefix test every special form needs. */
export function zerosThrough(h: Hextets, n: number): boolean {
  for (let i = 0; i < n; i++) {
    if (h[i] !== 0) return false;
  }
  return true;
}

/** The dotted-quad an IPv6 form embeds in its low 32 bits (hextets 6–7). */
export function embeddedIpv4(h: Hextets): string {
  return hextetPairToIpv4(h[6], h[7]);
}

function hextetPairToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isLocalIpv4(a: number, b: number): boolean {
  // local: 0/8, 127/8, 169.254/16 (incl. cloud metadata), 224/4 (multicast).
  if (a === 0 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  return a >= 224 && a <= 239;
}

function isPrivateRfc1918OrReservedIpv4(a: number, b: number): boolean {
  // private: 240/4 (reserved, includes 255.255.255.255), 10/8, 100.64/10 CGNAT, 172.16/12, 192.168/16, 198.18/15.
  if (a >= 240 || a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return a === 198 && (b === 18 || b === 19);
}

function isDocumentationIpv4(a: number, b: number, c: number): boolean {
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, 192.0.2/24
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100/24
  return a === 203 && b === 0 && c === 113; // 203.0.113/24
}

function classifyIpv4(v4: readonly number[]): AddressClass {
  const [a, b, c] = v4 as [number, number, number, number];
  if (isLocalIpv4(a, b)) return "local";
  if (isPrivateRfc1918OrReservedIpv4(a, b) || isDocumentationIpv4(a, b, c)) return "private";
  return "public";
}

/**
 * The IPv4 address an IPv6 form embeds, for the four embedding forms; `null` for any other address.
 * `::` and `::1` are classified before this is consulted, so they never reach the compatible arm.
 */
function embeddedIpv4Of(h: Hextets): string | null {
  // IPv4-mapped `::ffff:0:0/96`.
  if (zerosThrough(h, 5) && h[5] === 0xffff) return embeddedIpv4(h);
  // IPv4-compatible `::/96`, e.g. `::7f00:1`.
  if (zerosThrough(h, 6)) return embeddedIpv4(h);
  // NAT64 well-known prefix `64:ff9b::/96` (RFC 6052 § 2.1).
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return embeddedIpv4(h);
  }
  // 6to4 `2002::/16` (RFC 3056): the IPv4 is bits 16–47, hextets 1–2.
  if (h[0] === 0x2002) return hextetPairToIpv4(h[1], h[2]);
  return null;
}

function classifyIpv6(h: Hextets): AddressClass {
  if (zerosThrough(h, 7) && (h[7] === 0 || h[7] === 1)) return "local"; // `::`, `::1`
  if ((h[0] & 0xffc0) === 0xfe80) return "local"; // link-local fe80::/10
  if ((h[0] & 0xff00) === 0xff00) return "local"; // multicast ff00::/8

  const v4 = embeddedIpv4Of(h);
  if (v4 !== null) return classifyAddress(v4);

  if ((h[0] & 0xfe00) === 0xfc00) return "private"; // unique-local fc00::/7
  if ((h[0] & 0xffc0) === 0xfec0) return "private"; // deprecated site-local fec0::/10
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return "private"; // 64:ff9b:1::/48
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return "private"; // 100::/64
  if (h[0] === 0x2001 && h[1] === 0x0db8) return "private"; // documentation 2001:db8::/32
  if (h[0] === 0x2001 && h[1] === 0) return "private"; // Teredo 2001::/32
  return "public";
}

/** Classify an IP address literal per spec § Address classification. Unparseable → `local`. */
export function classifyAddress(addr: string): AddressClass {
  // Any zone (`fe80::1%eth0`, `::1%lo`) scopes the address to a local interface.
  if (addr.includes("%")) return "local";
  const v4 = parseIpv4(addr);
  if (v4 !== null) return classifyIpv4(v4);
  const h = parseIpv6(addr);
  if (h !== null) return classifyIpv6(h);
  return "local";
}
