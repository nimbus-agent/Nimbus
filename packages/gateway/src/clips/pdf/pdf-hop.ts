import { isListedHop, type PdfHostEntry } from "../../config/clips-toml.ts";
import { classifyAddress } from "../../util/ip-address.ts";
import { unbracketHost } from "../../util/safe-fetch.ts";

/**
 * The pure per-hop checks of a PDF clip download (spec § The download, steps 1–5): what a hop's
 * URL is allowed to be, and what its resolved addresses are allowed to be. The I/O, the ledger row
 * and the request itself live in `pdf-fetch.ts`.
 */
export interface HopPlan {
  readonly url: URL;
  /** The hostname, IPv6 brackets removed: what is looked up, classified and reported. */
  readonly host: string;
  /** The effective port: the explicit one, else the scheme's default. */
  readonly port: number;
  /** Owner-listed in `[clips] pdf_hosts` (and the chain started listed). */
  readonly listed: boolean;
  /** `url.host`: brackets kept, a default port omitted. The ledger row's destination. */
  readonly destination: string;
}

const REFUSE = Object.freeze({ refuse: "host_not_allowed" as const });

/**
 * Steps 1–4 for one hop. `startListed` is whether the chain's first URL was listed (pass `true`
 * for the first hop itself): a hop may be listed only if the chain started listed, so a public
 * page cannot redirect into the owner's network.
 */
export function planHop(
  url: URL,
  hosts: readonly PdfHostEntry[],
  startListed: boolean,
): HopPlan | { readonly refuse: "host_not_allowed" } {
  if (url.username !== "" || url.password !== "") return REFUSE;
  // Only config entries have a trailing dot stripped; a hop's hostname is never rewritten.
  if (url.hostname === "" || url.hostname.endsWith(".")) return REFUSE;
  const scheme = url.protocol;
  if (scheme !== "https:" && scheme !== "http:") return REFUSE;
  const defaultPort = scheme === "https:" ? 443 : 80;
  // `URL.port` is "" for the scheme's default port; the list matches on the effective one.
  const port = url.port === "" ? defaultPort : Number(url.port);
  const listed = startListed && isListedHop(hosts, url.hostname, port, scheme);
  if (!listed && (scheme !== "https:" || port !== defaultPort)) return REFUSE;
  return { url, host: unbracketHost(url.hostname), port, listed, destination: url.host };
}

/**
 * Step 5: an unlisted hop passes only if every address is `public`; a listed hop passes if none is
 * `local` (private ranges are what listing permits; loopback, link-local, multicast and zoned
 * addresses never are). An empty answer fails closed here; the caller reports it as a DNS failure.
 */
export function checkAddresses(
  addresses: readonly string[],
  listed: boolean,
): "ok" | "host_not_allowed" {
  if (addresses.length === 0) return "host_not_allowed";
  const pass = listed
    ? addresses.every((a) => classifyAddress(a) !== "local")
    : addresses.every((a) => classifyAddress(a) === "public");
  return pass ? "ok" : "host_not_allowed";
}
