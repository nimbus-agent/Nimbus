/** Which header names a generated request may carry. */

/** Header parameters the generated request sets itself. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set(["accept", "content-type", "authorization"]);
/** Headers that would redirect or reframe the request (Bun sends a caller-set Host as is). */
const TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "cookie",
  "connection",
  "content-length",
  "transfer-encoding",
  "te",
  "upgrade",
  "keep-alive",
  "expect",
]);
/** An RFC 7230 token: the only shape a header name may have. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function isTransportHeader(lower: string): boolean {
  return TRANSPORT_HEADERS.has(lower) || lower.startsWith("proxy-");
}

/** Why a header PARAMETER is dropped, or undefined to keep it. */
export function headerDropReason(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (RESERVED_HEADERS.has(lower)) return "is set by the extension";
  if (!HEADER_TOKEN.test(name)) return "is not a valid header name";
  if (isTransportHeader(lower)) return "is a header the extension may not set";
  return undefined;
}

/** A header an apiKey credential may not travel in. */
export function credentialHeaderRefused(name: string): boolean {
  return !HEADER_TOKEN.test(name) || isTransportHeader(name.toLowerCase());
}
