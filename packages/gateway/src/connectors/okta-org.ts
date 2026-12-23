/** An IPv4 or IPv6 literal, as the URL parser writes it (`0x7f.1` is already `127.0.0.1`). */
const IP_LITERAL = /^(?:\[.*\]|\d{1,3}(?:\.\d{1,3}){3})$/;

function isPublicName(hostname: string): boolean {
  const name = hostname.replace(/\.$/, "");
  return name.includes(".") && !IP_LITERAL.test(name) && !name.endsWith(".localhost");
}

/**
 * The org's origin from the stored `okta.org_url`, by the connector's own rule: a bare https origin on the default
 * port, never an address or this machine. An org may use a domain of its own, so there is no list of suffixes.
 * `null` refuses it: the token is then sent nowhere.
 */
export function oktaOrgOrigin(raw: string): string | null {
  if (!URL.canParse(raw)) return null;
  const u = new URL(raw);
  const bare =
    u.username === "" &&
    u.password === "" &&
    u.port === "" &&
    u.pathname === "/" &&
    !/[?#]/.test(raw);
  return u.protocol === "https:" && bare && isPublicName(u.hostname) ? u.origin : null;
}
