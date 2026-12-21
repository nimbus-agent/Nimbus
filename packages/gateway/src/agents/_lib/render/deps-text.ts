// The deps-update renderer's two hardening helpers: every untrusted string of the brief (package, versions, PR and
// issue titles, URLs, owner labels, paths, advisory ids, manifests, service ids, repo names) goes through exactly
// one of them, once.
//
// On top of `hardenedPlain` / `hardenedTitleLink` (line structure dropped, brackets and backslashes escaped, `http(s)`
// links only), `<` and `&` are backslash-escaped, so a `<script>` tag or a `&#8238;` entity in a bot PR's text renders
// as its own characters instead of HTML or an invisible bidi override. A backslash escape added AFTER the base helper
// cannot be undone by it (the base helper has already escaped every backslash the input carried).

import { hardenedPlain, hardenedTitleLink, stripLineStructureChars } from "./text.ts";

const HTML_START_RE = /[<&]/g;

/** `<` and `&` backslash-escaped; for Markdown that is already hardened (never for raw text). */
export function inertHtml(markdown: string): string {
  return markdown.replace(HTML_START_RE, (c) => `\\${c}`);
}

/** Untrusted text as inert plain Markdown, capped at `max` characters. */
export function depsPlain(text: string, max = 80): string {
  return inertHtml(hardenedPlain(text, max));
}

/**
 * An untrusted title, linked to `url` when it is an `http(s)` address and plain otherwise. Backticks are dropped and
 * the title capped BEFORE the one `hardenedTitleLink` pass (a code span could otherwise swallow the link's brackets).
 */
export function depsTitleLink(title: string, url: string | null, max = 120): string {
  const plain = stripLineStructureChars(title).replaceAll("`", "");
  const capped = plain.length > max ? `${plain.slice(0, max)}…` : plain;
  return inertHtml(hardenedTitleLink(capped, url));
}
