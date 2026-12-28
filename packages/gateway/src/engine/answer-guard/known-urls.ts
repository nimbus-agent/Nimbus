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

/** Without the characters of `ends` at its end. A loop: `/[...]+$/` is slow on a long row of them. */
export function trimEndOf(text: string, ends: string): string {
  let end = text.length;
  while (end > 0 && ends.includes(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/** The web addresses in the user's own text, each also without the punctuation that ends a sentence. */
export function urlsIn(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"`|^{}[\]]+/gi) ?? [];
  return found.flatMap((url) => [url, trimEndOf(url, ").,;:!?'*_~")]);
}
