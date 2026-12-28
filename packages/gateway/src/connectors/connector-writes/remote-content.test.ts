import { describe, expect, test } from "bun:test";
import {
  cssLoadsRemote,
  driveMimeTypeScans,
  remoteContentIn,
  urlIsExternal,
} from "./remote-content.ts";
import {
  expectAllowed,
  expectRefused,
  FULLWIDTH_COLON,
  LF,
  TAB,
  ZWSP,
} from "./testing/remote-content.test-helpers.ts";

const NUL = String.fromCodePoint(0x00);
const FULLWIDTH_SOLIDUS = String.fromCodePoint(0xff0f);
const FULLWIDTH_SEMICOLON = String.fromCodePoint(0xff1b);

// ---------------------------------------------------------------------------------------------
// R2: urlIsExternal (Review Focus 2)
// ---------------------------------------------------------------------------------------------

describe("urlIsExternal (plan R2)", () => {
  const external: readonly (readonly [string, string])[] = [
    ["protocol-relative //", "//h"],
    ["backslashes", "\\\\h"],
    ["slash, backslash", "/\\h"],
    ["backslash, slash", "\\/h"],
    ["a TAB between the slashes", `/${TAB}/h`],
    ["leading spaces and a NUL", ` ${NUL}//h`],
    ["upper-case scheme", "HTTPS://h"],
    ["decimal entity in the scheme", "&#104;ttps://h"],
    ["hex entity slashes", "&#x2F;&#x2F;h"],
    ["decimal entity slashes", "&#47;&#47;h"],
    ["decimal entity slashes without `;`", "&#47&#47h"],
    ["an unknown named entity (&sol;)", "&sol;&sol;h"],
    ["an unknown entity inside the scheme (&Tab;)", "ht&Tab;tps://h"],
    ["a line feed inside javascript:", `java${LF}script:alert(1)`],
    ["data:", "data:image/png;base64,AAAA"],
    ["a fullwidth colon (NFKC)", `https${FULLWIDTH_COLON}//h`],
    ["a zero-width space between the slashes", `/${ZWSP}/h`],
    ["mailto:", "mailto:x@h"],
    ["a Windows drive", "C:\\x.png"],
    ["an absolute tenant URL", "https://acme.atlassian.net/wiki/download/x.png"],
    ["a value that does not settle", "&amp;amp;amp;amp;amp;"],
  ];
  test.each(external)("external in both settings: %s", (_label, v) => {
    expect(urlIsExternal(v, { allowCid: false })).toBe(true);
    expect(urlIsExternal(v, { allowCid: true })).toBe(true);
  });

  test.each([["cid:logo"], ["CID:logo"], ["&#99;id:logo"]])(
    "%s: allowed only with allowCid (Outlook)",
    (v) => {
      expect(urlIsExternal(v, { allowCid: true })).toBe(false);
      expect(urlIsExternal(v, { allowCid: false })).toBe(true);
    },
  );

  test.each([
    ["x.png"],
    ["#a"],
    [""],
    ["/wiki/download/attachments/1/x.png"],
    ["a/b//c"],
    ["a.png?x=1&amp;y=2"],
  ])("not external: %s", (v) => {
    expect(urlIsExternal(v, { allowCid: false })).toBe(false);
    expect(urlIsExternal(v, { allowCid: true })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// R4 step 5: cssLoadsRemote
// ---------------------------------------------------------------------------------------------

describe("cssLoadsRemote (plan R4 step 5 and Review fix 1)", () => {
  test.each([
    ["@import", "@import 'x.css'"],
    ["a hex escape inside url", "p{background:u\\72l(x)}"],
    ["a comment inside url", "p{background:u/**/rl(x)}"],
    ["image-set", "background-image:image-set('//h' 1x)"],
    ["behavior", "behavior:url(x.htc)"],
    ["an unterminated comment", "color:red /* unterminated"],
    ["escapes forming a comment around image()", "\\2f\\2a x image('https://x') x \\2a\\2f"],
    ["escapes forming a comment opener (Review fix 1)", "color:red \\2f\\2a"],
    ["escapes forming a comment closer (Review fix 1)", "color:red \\2a\\2f"],
    ["image()", "background:image('x.png')"],
    ["-webkit-image-set()", "background:-webkit-image-set('x.png' 1x)"],
    ["cross-fade()", "background:cross-fade(a, b)"],
    ["element()", "background:element(#x)"],
    ["src()", "background:src('x')"],
    ["expression()", "width:expression(alert(1))"],
    ["upper-case URL(", "background:URL(x)"],
    ["whitespace before (", "background:url (x)"],
    [
      "a comment inside a string does not hide url",
      `content:"/*";background:url(//h);content:"*/"`,
    ],
    ["an escaped @import", "@\\69mport 'x.css'"],
    ["an entity-encoded url", "&#117;rl(x)"],
    ["an entity inside url", "u&#x72;l(x)"],
    ["an entity-encoded comment opener left open", "a&#47;&#42; b"],
    ["url(cid:)", "background:url(cid:x)"],
    ["url(#) outside Drive markup", "fill:url(#a)"],
    ["a relative url", "background:url(x.png)"],
    ["a zero-width space inside url (deleted form)", `u${ZWSP}rl(x)`],
    ["an escaped newline joining url", `ur\\${LF}l(x)`],
  ])("refused: %s", (_label, css) => {
    expect(cssLoadsRemote(css)).toBe(true);
  });

  test.each([
    ["a colour", "color:red"],
    ["a string", `content:"a"`],
    ["a closed comment", "/* note */ color:red"],
    ["an escaped letter", "font-family:\\41rial"],
    ["a word containing url without (", "--urlish:1"],
  ])("allowed: %s", (_label, css) => {
    expect(cssLoadsRemote(css)).toBe(false);
  });

  test.each([
    ["fill:url(#g)"],
    ["fill:url( '#g' )"],
    [`fill:url("#g")`],
    ["fill:url(#a); stroke:url(#b)"],
  ])("Drive markup allows a fragment url: %s", (css) => {
    expect(cssLoadsRemote(css, { allowFragmentUrl: true })).toBe(false);
    expect(cssLoadsRemote(css)).toBe(true);
  });

  test.each([
    ["every url( is checked (Review fix 3)", "filter:url(#a) url(https://x/y.svg#z)"],
    ["an external fragment", "fill:url(//h#g)"],
    ["an unterminated url", "mask:url(#m"],
    ["an unterminated quoted url", "mask:url('#m)"],
    ["an empty url", "fill:url()"],
    // CSS bad-url and bad-string rules (final review item 3).
    ["an unquoted argument followed by another word", "fill:url(#a url(#b))"],
    ["an unquoted argument holding a quote", "fill:url(#a'x)"],
    ["an unquoted argument holding `(`", "fill:url(#a(x))"],
    ["a quoted argument crossing a newline", "fill:url('#a\nb')"],
    ["a quoted argument with text before `)`", "fill:url('#a' x)"],
    ["@import is never relaxed", "@import url(#x)"],
    ["image() is never relaxed", "fill:image(#x)"],
  ])("Drive markup still refuses: %s", (_label, css) => {
    expect(cssLoadsRemote(css, { allowFragmentUrl: true })).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// R11 + R12: Drive markup files (Review Focus 5)
// ---------------------------------------------------------------------------------------------

/** How Task 5 composes the Drive row: scanned by type, then refused by content. */
function driveRefused(mimeType: unknown, content: string): boolean {
  return driveMimeTypeScans(mimeType) && remoteContentIn("drive-markup", content);
}

describe("Drive mimeType matching (plan R11)", () => {
  const PIXEL = "<img src=//h>";

  test.each([
    ["text/html"],
    // The essence is lower-cased; were it not, (d)'s lower-case-only pattern would still scan it.
    ["TEXT/HTML"],
    ["text/html; charset=utf-8"],
    ["text/html;charset=UTF-8"],
    [" text/html "],
    [`${TAB}text/html${TAB}`],
    // The FOLDED form is defence in depth: a non-ASCII or invisible character already fails (d)'s
    // clean-token pattern in the RAW form, so both spellings scan either way.
    [`text${ZWSP}/html`],
    [`text${FULLWIDTH_SOLIDUS}html`],
    [`text/plain${FULLWIDTH_SEMICOLON} x`],
    ["application/xhtml+xml"],
    ["image/svg+xml"],
    ["image/SVG+XML; charset=utf-8"],
    ["text/xml"],
    ["application/xml"],
    ["application/rss+xml"],
    ["text/x-html"],
    ["image/svg"],
    ["application/vnd.google-apps.document"],
    [""],
    ["text/ html"],
    ["html"],
    ["text"],
    ["a/b/c"],
  ])("scanned: %p", (mime) => {
    expect(driveMimeTypeScans(mime)).toBe(true);
    expect(driveRefused(mime, PIXEL)).toBe(true);
  });

  test.each([[42], [null], [true], [{}]])("a non-string is scanned: %p", (mime) => {
    expect(driveMimeTypeScans(mime)).toBe(true);
  });

  test.each([
    [undefined],
    ["text/plain"],
    ["TEXT/PLAIN"],
    ["text/plain; charset=utf-8"],
    ["text/csv"],
    ["text/markdown"],
    ["application/json"],
    ["image/png"],
  ])("not scanned (the same content is allowed, shown verbatim): %p", (mime) => {
    expect(driveMimeTypeScans(mime)).toBe(false);
    expect(driveRefused(mime, PIXEL)).toBe(false);
  });

  test("an empty file of a markup type is allowed", () => {
    expect(driveRefused("text/html", "")).toBe(false);
  });
});

describe("Drive SVG and XHTML (plan R12)", () => {
  const DRIVE: readonly (readonly [string, string, string])[] = [
    [
      "an SVG image href",
      `<svg><image href="//h/x.png"/></svg>`,
      `<svg><image href="x.png"/></svg>`,
    ],
    [
      "an SVG image xlink:href",
      `<svg><image xlink:href="https://h/x.png"/></svg>`,
      `<svg><image xlink:href="#x"/></svg>`,
    ],
    ["an SVG use", `<svg><use href="https://h/s.svg#i"/></svg>`, `<svg><use href="#i"/></svg>`],
    ["an SVG feImage", "<svg><feImage href=//h/></svg>", "<svg><feImage href=#i /></svg>"],
    [
      "foreignObject",
      "<svg><foreignObject><p>x</p></foreignObject></svg>",
      "<svg><g><text>x</text></g></svg>",
    ],
    ["FOREIGNOBJECT", "<FOREIGNOBJECT></FOREIGNOBJECT>", "<G></G>"],
    ["a prefixed foreignObject", "<svg:foreignObject/>", "<svg:g/>"],
    [
      "@import in an SVG style",
      "<svg><style>@import url(//h/x.css);</style></svg>",
      "<svg><style>rect{fill:red}</style></svg>",
    ],
    [
      "an external url in an SVG style",
      "<svg><style>rect{fill:url(https://h/p.svg#g)}</style></svg>",
      "<svg><style>rect{fill:url(#g)}</style></svg>",
    ],
    ["an external fill", `<rect fill="url(https://h/p.svg#g)"/>`, `<rect fill="url(#g)"/>`],
    ["a quoted external filter", `<rect filter="url( '//h#f' )"/>`, `<rect filter="url( '#f' )"/>`],
    ["an unterminated mask url", `<rect mask="url(#m"/>`, `<rect mask="url(#m)"/>`],
    [
      "every url( is checked (Review fix 3)",
      `<rect filter="url(#a) url(https://x/y.svg#z)"/>`,
      `<rect filter="url(#a) url(#b)"/>`,
    ],
    ["an image-set mask", `<rect mask="image-set('//h' 1x)"/>`, `<rect mask="url(#m)"/>`],
    [
      "an escaped url in a presentation attribute",
      `<rect fill="u\\72l(//h)"/>`,
      `<rect fill="u\\72l(#g)"/>`,
    ],
    [
      "an entity-encoded url in a presentation attribute",
      `<rect fill="&#117;rl(//h)"/>`,
      `<rect fill="&#117;rl(#g)"/>`,
    ],
    [
      "an external url in a style attribute",
      `<rect style="fill:url(//h)"/>`,
      `<rect style="fill:url(#g)"/>`,
    ],
    [
      "SMIL set href",
      `<set attributeName="href" to="//h"/>`,
      `<set attributeName="opacity" to="1"/>`,
    ],
    [
      "SMIL animate xlink:href",
      `<animate attributeName="xlink:href" values="a;//h"/>`,
      `<animate attributeName="x" values="a;//h"/>`,
    ],
    [
      "SMIL src (upper case)",
      `<animate attributeName="SRC" values="x"/>`,
      `<animate attributeName="r" values="x"/>`,
    ],
    [
      "SMIL values holding a url(",
      `<animate attributeName="fill" values="url(//h)"/>`,
      `<animate attributeName="fill" values="url(#a)"/>`,
    ],
    ["xml-stylesheet", `<?xml-stylesheet href="//h/x.css"?>`, `<?xml version="1.0"?>`],
    [
      "an upper-case XML-STYLESHEET",
      `<?XML-STYLESHEET href="x.css"?>`,
      `<?xml version="1.0" encoding="UTF-8"?>`,
    ],
    ["a SYSTEM doctype", `<!DOCTYPE svg SYSTEM "https://h/x.dtd">`, "<!DOCTYPE svg>"],
    [
      "a doctype internal subset",
      `<!DOCTYPE svg [<!ENTITY e SYSTEM "https://h">]>`,
      "<!DOCTYPE svg>",
    ],
    [
      "the XHTML PUBLIC doctype (owner-accepted over-refusal)",
      `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">`,
      "<!DOCTYPE html>",
    ],
    [
      "CDATA in an SVG style",
      "<svg><style><![CDATA[rect{fill:red}]]></style></svg>",
      "<svg><style>rect{fill:red}</style></svg>",
    ],
    ["an event handler", `<svg onload="x"></svg>`, `<svg id="x"></svg>`],
    ["an unclosed style", "<svg><style>rect{}", "<svg><style>rect{}</style>"],
    ["an HTML iframe", "<iframe src=x></iframe>", "<p>x</p>"],
    ["a cid image (no cid: in Drive)", `<img src="cid:x">`, `<img src="x">`],
  ];

  test.each(DRIVE)("%s", (_label, refused, allowed) => {
    expectRefused("drive-markup", refused, true);
    expectAllowed("drive-markup", allowed);
  });

  test.each([
    ["a gradient fill", `<svg><rect fill="url(#g)"/><linearGradient id="g"/></svg>`],
    ["a fragment fill in a style attribute", `<rect style="fill:url(#g)"/>`],
    ["an SVG link", `<svg><a href="https://h"><text>x</text></a></svg>`],
    ["an XML declaration", `<?xml version="1.0"?>`],
    [
      "SVG namespaces",
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><rect/></svg>`,
    ],
    [
      "an HTML page with a link",
      `<!DOCTYPE html><html><body><a href="https://h/?a=1&amp;b=2">x</a></body></html>`,
    ],
    ["a path", `<path d="M0 0 L10 10 Z"/>`],
  ])("allowed: %s", (_label, text) => {
    expectAllowed("drive-markup", text);
  });

  test("R6 (Drive): a fragment url( is not tripped, any other is", () => {
    expect(remoteContentIn("drive-markup", "fill: url( '#g' ) in prose")).toBe(false);
    expect(remoteContentIn("drive-markup", "fill: url(x) in prose")).toBe(true);
    expect(remoteContentIn("drive-markup", "fill: url(x) in prose", { tripwire: false })).toBe(
      false,
    );
    expect(remoteContentIn("drive-markup", "a url(#a) then url(x)")).toBe(true);
  });

  test("an unsettled attributeName or declaration is refused", () => {
    expectRefused("drive-markup", `<set attributeName="&amp;amp;amp;amp;amp;"/>`, true);
    expectRefused("drive-markup", "<!x &amp;amp;amp;amp;amp;>", true);
  });

  test("a non-`!`, non-`?` declaration is not an XML declaration", () => {
    expectAllowed("drive-markup", "</1>");
  });

  test("markup that does not tokenize is refused", () => {
    expectRefused("drive-markup", "<svg", true);
  });
});
