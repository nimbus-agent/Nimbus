/** How a link that Nimbus did not supply is shown: readable, and nothing a client turns into a link. */

const PATH_MAX_CHARS = 80;

/** Characters that mean something to Markdown, or end the note, are shown percent-encoded. */
function plainPath(path: string): string {
  const clipped = path.length > PATH_MAX_CHARS ? `${path.slice(0, PATH_MAX_CHARS)}...` : path;
  return clipped
    .replaceAll(/[!()[\]<>`*|\\]/g, (c) => `%${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}`)
    .replaceAll("//", "/ /")
    .replaceAll(":", "[:]")
    .replaceAll(/www\./gi, (w) => `${w.slice(0, -1)}[.]`);
}

export function breakHost(hostname: string): string {
  return hostname.replaceAll(".", "[.]");
}

/** For what does not parse: every dot and every colon is broken. */
function brokenText(raw: string): string {
  return plainPath(raw)
    .replaceAll("[.]", ".")
    .replaceAll("[:]", ":")
    .replaceAll(/[.:]/g, (c) => `[${c}]`);
}

/** Without the user part: `https://github.com@evil.example/` goes to evil.example. */
export function describeUncheckedLink(raw: string): string {
  const withScheme = /^www\./i.test(raw) ? `https://${raw}` : raw.replace(/^[/\\]{2,}/, "https://");
  const url = URL.canParse(withScheme) ? new URL(withScheme) : undefined;
  if (url === undefined || url.hostname === "" || !/^https?:$/.test(url.protocol)) {
    return `link not checked: ${brokenText(raw)}`;
  }
  const path = url.pathname === "/" ? "" : plainPath(url.pathname);
  const more = url.search === "" && url.hash === "" ? "" : "?...";
  const port = url.port === "" ? "" : `[:]${url.port}`;
  return `link not checked: ${breakHost(url.hostname)}${port}${path}${more}`;
}
