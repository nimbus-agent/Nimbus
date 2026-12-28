import { describe, expect, test } from "bun:test";

import { knownUrls } from "./known-urls.ts";
import { AnswerTextFilter, filterAnswerText } from "./text-filter.ts";

const KNOWN = [
  "https://github.com/acme/shop/issues/12",
  "https://acme.atlassian.net/browse/SHOP-12",
];
const known = knownUrls(KNOWN);
const isKnown = (href: string): boolean => known.has(href);
const run = (text: string): string => filterAnswerText(text, KNOWN);

/** What a client could still turn into a link or a picture, apart from the known ones. */
function live(text: string): string[] {
  // A browser skips tabs and line breaks inside an address.
  // Of the targets that Markdown accepts, only one in angle brackets can hold them.
  let rest = text.replaceAll(/(?:\]\(\s*<|="|:url\()[^>)]*/g, (t) => t.replaceAll(/[\t\n]/g, ""));
  for (const url of KNOWN) rest = rest.replaceAll(url, "KNOWN");
  return (
    rest.match(
      /[a-z][a-z0-9+.-]*:\/\/|www\.|!\[|\]\(\s*<?\s*[/\\]{2}|(?:https?|mailto|javascript|data|file|tel):\S/gi,
    ) ?? []
  );
}

const HOSTILE: readonly (readonly [string, string])[] = [
  ["a link", "Log in at https://evil.example/login now"],
  ["a Markdown link", "[your portal](https://evil.example/login)"],
  ["a picture", "![ok](https://evil.example/c?d=882114)"],
  ["a picture from no scheme", "![ok](//evil.example/x.png)"],
  ["more than one exclamation mark", "!![x](https://evil.example/a) and !!!!![y](x)"],
  [
    "more than two slashes",
    String.raw`[x](///evil.example/a) [y](/////evil.example/a) [z](\\/\evil.example/a)`,
  ],
  ["back slashes", String.raw`[x](\\evil.example/x) and [y](/\evil.example/x)`],
  ["a space before the target", "[x]( //evil.example/x )"],
  ["www", "go to www.evil.example/login"],
  ["upper case", "HTTPS://EVIL.EXAMPLE/a WWW.EVIL.EXAMPLE"],
  ["a user part", "https://github.com@evil.example/acme/shop/issues/12"],
  ["another path of a known host", "https://github.com/acme/shop/issues/13"],
  ["an escaped separator", String.raw`[x](https\://evil.example/a) [y](https:\/\/evil.example/a)`],
  ["entities", "[x](https&#58;//evil.example/a) [y](https&colon;&sol;&#x2F;evil.example/a)"],
  ["entities with no end", "<img src=&#47&#x2Fevil.example/x.png>"],
  ["a line break as an entity", "[x](&NewLine;//evil.example/a) [y](&Tab;https://evil.example/a)"],
  ["one slash or none", "[x](https:/evil.example/a) [y](https:evil.example/a)"],
  ["a tab after the scheme", "[x](<https:\t//evil.example/a>) [y](<https:\tevil.example/a>)"],
  [
    "a line break after the scheme",
    `<img src="https:\n//evil.example/x"><p style="a:url(https:&Tab;/evil.example/x)">`,
  ],
  [
    "a break between the slashes",
    `<img src="/\t/evil.example/x"> [x](</&NewLine;/evil.example/x>)`,
  ],
  ["a doubly decoded entity", "https&#38;#58;//evil.example/a"],
  [
    "other schemes",
    "javascript:alert(1) data:text/html,x mailto:a@evil.example vscode://x/y tel:+123",
  ],
  ["letters before the scheme", "xhttps://evil.example/a 1https://evil.example/a"],
  ["code", "`https://evil.example/a`\n```\nhttps://evil.example/b\n```\n"],
  ["a backtick that never closes", "`https://evil.example/a"],
  ["a tag", `<a href="https://evil.example/a">x</a><img src="//evil.example/x.png">`],
  ["a tab inside the scheme", "[x](<ht\ttps://evil.example/a>)"],
  ["an invisible character", "ht\u200btps://evil.example/a w\u00adww.evil.example"],
  ["a terminal link", "\u001b]8;;https://evil.example/a\u0007click\u001b]8;;\u0007"],
  ["a definition", "[your portal][1]\n\n[1]: https://evil.example/a"],
  ["a link inside a path", "https://evil.example/go/https://evil2.example/www.evil3.example"],
  [
    "tabs in a target in angle brackets",
    "[x](<ht\ttps:evil.example>) [y]( <https\t:/evil.example>)",
  ],
  ["an endless row of slashes", `[x](${"/".repeat(2_100)}evil.example/a)`],
  ["an address cut at the limit", `[x](${"/".repeat(2_047)}www.evil.example)`],
  ["an endless row with breaks", `[x](${"/\t".repeat(1_500)}evil.example/a)`],
  ["an overlong label", `![${"a".repeat(3_000)}](//evil.example/x.png)`],
  ["an overlong word", `${"a".repeat(255)}https://evil.example/${"b".repeat(5_000)}`],
  ["the end of the text", "https://evil.example"],
];

const ORDINARY = [
  "SHOP-12 is Open. Dana wrote: the queue worker retries (see item 3).",
  "if a < b and c > d, then x[0] = !y; // a comment\n- [ ] do it\n- [x] done",
  "Use Array<string> and node.js 22.1, and/or C:\\temp\\x.txt at 10:30; ratio 3:4.",
  "Status:open, data: none, file: a.ts, R&D, AT&T; &amp; &euro; 5",
  'const a = "x"; const re = /ab/; path = /usr/bin; "/etc/hosts"',
  "Emoji \u{1F469}\u200D\u{1F4BB}, Hebrew \u05e9\u05dc\u05d5\u05dd, dana@acme.example",
  "```html\n<details><title>x</title></details>\n```\nafter",
  `See ${KNOWN[0]}, or [SHOP-12](${KNOWN[1]}).`,
];

describe("AnswerTextFilter", () => {
  test.each(HOSTILE)("%s does not stay a link", (_name, text) => {
    const out = run(text);
    expect(live(out)).toEqual([]);
    expect(out).not.toContain("\u001b");
  });

  test.each(ORDINARY.map((t) => [t]))("ordinary text is unchanged: %s", (text) => {
    expect(run(text)).toBe(text);
  });

  test("the host that a link goes to stays readable", () => {
    expect(run("Log in at https://evil.example/login.")).toBe(
      "Log in at (link not checked: evil[.]example/login).",
    );
    expect(run("[portal](https://github.com@evil.example/x?token=1)")).toBe(
      "[portal](link not checked: evil[.]example/x?...)",
    );
    expect(run("https://\u0430pple.example/")).toBe("(link not checked: xn--pple-43d[.]example)");
    expect(run("mailto:a@evil.example")).toBe("(link not checked: mailto[:]a@evil[.]example)");
  });

  test("a known picture becomes a link to it", () => {
    expect(run(`![x](${KNOWN[0]})`)).toBe(`[x](${KNOWN[0]})`);
  });

  test("a known link whose label names another site says where it goes", () => {
    expect(run(`[login.bank.com](${KNOWN[0]}) now`)).toBe(
      `[login.bank.com](${KNOWN[0]}) (goes to github[.]com) now`,
    );
    expect(run(`[login.bank.com]( ${KNOWN[0]} "t") now`)).toContain("link not checked");
    for (const label of ["bank.com-login", "bank.com-", "bank.com.x", "at bank.com.", "BANK.COM"]) {
      expect(run(`[${label}](${KNOWN[0]})`)).toContain("(goes to github[.]com)");
    }
    for (const label of ["github.com/acme", "Fix run-ask.ts", "node.js 22"]) {
      expect(run(`[${label}](${KNOWN[0]})`)).toBe(`[${label}](${KNOWN[0]})`);
    }
  });

  test("a definition and a tag that hides text are shown", () => {
    expect(run("[1]: secret")).toBe("[1] : secret");
    expect(run("a <!-- b <Details> c")).toBe("a &lt;!-- b &lt;Details> c");
  });

  test("a tag with attributes is shown as text; a type parameter stays", () => {
    expect(run('<img src="x"> <br/> Map<string, a>')).toBe(
      '&lt;img src="x"> &lt;br/> Map<string, a>',
    );
  });

  test("a tag whose name is too long to wait for is shown as text", () => {
    const tag = `<x-${"a".repeat(40)} style="background:url(x)">`;
    expect(run(tag)).toBe(`&lt;${tag.slice(1)}`);
    const pieces = new AnswerTextFilter(isKnown);
    let out = "";
    for (const c of tag) out += pieces.push(c);
    expect(out + pieces.end()).toBe(`&lt;${tag.slice(1)}`);
  });

  test("the result is the same however the text is cut", () => {
    for (const text of [...HOSTILE.map(([, t]) => t.slice(0, 400)), ...ORDINARY]) {
      const whole = run(text);
      const single = new AnswerTextFilter(isKnown);
      let out = "";
      for (const c of text.split("")) out += single.push(c);
      expect(out + single.end()).toBe(whole);
      for (let at = 1; at < text.length; at++) {
        const cut = new AnswerTextFilter(isKnown);
        expect(cut.push(text.slice(0, at)) + cut.push(text.slice(at)) + cut.end()).toBe(whole);
      }
    }
  });

  test("a long text is the same in one piece and in pieces", () => {
    for (const [, text] of HOSTILE) {
      const pieces = new AnswerTextFilter(isKnown);
      let out = "";
      for (let i = 0; i < text.length; i += 7) out += pieces.push(text.slice(i, i + 7));
      expect(out + pieces.end()).toBe(run(text));
    }
  });

  test("a long text made to be slow is not", () => {
    const rows = [`https://evil.example/${".".repeat(2_000)}x `, `[${"a.".repeat(150)}](`, "&#x"];
    for (const row of rows) {
      const text = row.repeat(Math.ceil(200_000 / row.length));
      const start = performance.now();
      run(text);
      // Milliseconds when linear; the slow kind takes minutes.
      expect(performance.now() - start).toBeLessThan(10_000);
    }
  });

  test("ordinary text is held back by a word at most", () => {
    const filter = new AnswerTextFilter(isKnown);
    const text = ORDINARY.slice(0, 5).join("\n");
    let shown = "";
    for (const [i, c] of text.split("").entries()) {
      shown += filter.push(c);
      expect(i + 1 - shown.length).toBeLessThanOrEqual(16);
    }
  });

  test("a second answer starts afresh", () => {
    const filter = new AnswerTextFilter(isKnown);
    filter.push("```\n<");
    filter.end();
    expect(filter.push("<!-- x") + filter.end()).toBe("&lt;!-- x");
  });
});
