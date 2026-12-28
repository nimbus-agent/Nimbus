/** Which links an answer may show as links: those of the items the model was given, and those the user typed. */

/** One spelling of a web address, so that `https://A.example` and `https://a.example/` are the same. */
export function webHref(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { href, protocol } = new URL(url);
  return protocol === "https:" || protocol === "http:" ? href : undefined;
}

export type IsKnownUrl = (href: string) => boolean;

export function knownUrls(urls: Iterable<string>): ReadonlySet<string> {
  const known = new Set<string>();
  for (const url of urls) {
    const href = webHref(url);
    if (href !== undefined) known.add(href);
  }
  return known;
}

/** The web addresses in the user's own text, each also without the punctuation that ends a sentence. */
export function urlsIn(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"`|^{}[\]]+/gi) ?? [];
  return found.flatMap((url) => [url, url.replace(/[).,;:!?'*_~]+$/, "")]);
}
