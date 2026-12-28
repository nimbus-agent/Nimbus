import { describe, expect, test } from "bun:test";
import { cssLoadsRemote, driveContentFormats, remoteContentIn } from "./remote-content.ts";
import {
  expectAllowed,
  expectRefused,
  FULLWIDTH_COLON,
  LF,
  macro,
  param,
  TAB,
  ZWSP,
} from "./testing/remote-content.test-helpers.ts";

describe("remoteContentIn: fail closed", () => {
  test("a throw inside a detector refuses", () => {
    const hostile = {
      get length(): number {
        return 1;
      },
      toLowerCase(): string {
        throw new Error("x");
      },
    };
    // A non-string reaching the detector (a caller bug) throws inside it and is refused.
    expect(remoteContentIn("outlook-html", hostile as unknown as string)).toBe(true);
  });
});

describe("edge paths (fail closed, and what stays allowed)", () => {
  const UNSETTLED = "&amp;amp;amp;amp;amp;";

  test("a value that does not settle is refused wherever it is read", () => {
    expect(cssLoadsRemote(UNSETTLED)).toBe(true);
    // The tripwire's forms do not settle either.
    expect(remoteContentIn("outlook-html", `<p>${UNSETTLED}</p>`)).toBe(true);
    expectRefused(
      "confluence-storage",
      `<ac:structured-macro ac:name="${UNSETTLED}"></ac:structured-macro>`,
      true,
    );
    expectRefused(
      "confluence-storage",
      macro("panel", `<ac:parameter ac:name="${UNSETTLED}">x</ac:parameter>`),
      true,
    );
  });

  test("CSS escapes: invalid code points decode to U+FFFD; CRLF after an escape is one space", () => {
    expect(cssLoadsRemote(String.raw`content:'\0 \d800 \110000'`)).toBe(false);
    expect(cssLoadsRemote(`background:u${String.raw`\72`}\r\nl(x)`)).toBe(true);
    expect(cssLoadsRemote(`background:u${String.raw`\72`}\tl(x)`)).toBe(true);
    // A trailing backslash contributes nothing.
    expect(cssLoadsRemote("color:red\\")).toBe(false);
  });

  test("a raw-text element nested in another is refused (never needed; keeps the walk linear)", () => {
    expectRefused("outlook-html", "<style><style>p{}</style></style>", true);
    expectRefused("outlook-html", "<title><style>p{}</style></title>", true);
    expectAllowed("outlook-html", "<style>p{}</style>");
    expectAllowed("outlook-html", "<style>p{}</style><style>q{}</style>");
    expectAllowed("outlook-html", "<title>a</title><textarea>b</textarea>");
  });

  test("a fake </style> closer does not end the CSS scan (adversarial review)", () => {
    const VTAB = String.fromCodePoint(0x0b);
    const escapedUrl = String.raw`p{background:u\72l(//h)}`;
    const escapedImport = String.raw`p{background:@\69mport "//h/x.css"}`;
    for (const format of [
      "outlook-html",
      "confluence-storage",
      "obsidian-markdown",
      "drive-markup",
    ] as const) {
      // Unclosed in HTML's view: refused as an unclosed raw-text element.
      expectRefused(format, `<style>p{}</style${VTAB}>${escapedUrl}`, true);
      expectRefused(format, `<style>p{}</style${ZWSP}>${escapedUrl}`, true);
      expectRefused(format, `<style>p{}</x:style>${escapedImport}`, true);
      // Closed later: the CSS after the fake closer is scanned (the union span) and refused.
      expectRefused(format, `<style>p{}</style${VTAB}>${escapedUrl}</style>`, true);
      expectRefused(format, `<style>p{}</style${ZWSP}>${escapedUrl}</style>`, true);
      expectRefused(format, `<style>p{}</x:style>${escapedImport}</style>`, true);
      // HTML ends at a closer inside an attribute; XML reads on to its end tag.
      expectRefused(format, `<style>p{}<a title="</style>">${escapedUrl}</style>`, true);
      // CSS that only HTML's source view sees (XML reads an attribute value, not text).
      expectRefused(format, `<style><a b=x}${escapedUrl}></a></style>`, true);
      expectAllowed(format, "<style><a b=x}p{color:red}></a></style>");
      // Twins: the same structure with inert CSS.
      expectAllowed(format, `<style>p{}</style><p>${escapedUrl.slice(0, 2)}</p>`);
    }
    // A real closer, any ASCII case, with a delimiter.
    expectAllowed("outlook-html", "<style>p{}</STYLE >x");
    expectAllowed("outlook-html", "<style>p{}</style\n>x");
  });

  test("the CSS scan decodes CSS escapes before matching function names (structural path)", () => {
    expectRefused("outlook-html", String.raw`<style>p{background:\75\72\6c(x)}</style>`, true);
    expectRefused("outlook-html", String.raw`<p style="background:\75 rl(x)">`, true);
  });

  test("the nested view is bounded in depth", () => {
    expectRefused("outlook-html", "<a <b <c <d <e <f>>", true);
    expectAllowed("outlook-html", "<a <b <c>>");
  });

  test("storage: macro attributes other than ac:name are ignored", () => {
    expectAllowed(
      "confluence-storage",
      `<ac:structured-macro ac:name="info" ac:schema-version="1" ac:macro-id="x"></ac:structured-macro>`,
    );
  });

  test("storage: a plain-text body outside any macro, or with more than its CDATA, is scanned", () => {
    expectAllowed("confluence-storage", "<ac:plain-text-body><![CDATA[x]]></ac:plain-text-body>");
    expectRefused(
      "confluence-storage",
      "<ac:plain-text-body><![CDATA[<base href=x>]]></ac:plain-text-body>",
      true,
    );
    expectRefused(
      "confluence-storage",
      macro("code", "<ac:plain-text-body><![CDATA[<base href=x>]]><b/></ac:plain-text-body>"),
      true,
    );
  });

  test("storage: a parameter's CDATA counts as its text; a parameter outside a macro is checked", () => {
    expectRefused("confluence-storage", macro("panel", param("x", "<![CDATA[https://h]]>")), true);
    expectAllowed("confluence-storage", param("x", "y"));
    // Elements inside a parameter do not count as its text (an excerpt-include page link).
    expectAllowed(
      "confluence-storage",
      macro("excerpt-include", param("", `<ac:link><ri:page ri:content-title="X"/></ac:link>`)),
    );
    expectRefused("confluence-storage", param("x", "//h"), true);
  });

  // Coordinator ruling on B3r concern 6: a parameter text is a URL only with a REAL URL scheme
  // (a scheme + `//`, or a listed scheme) or when protocol-relative.
  test.each([
    ["JaVaScRiPt:x"],
    ["javascript:alert(1)"],
    [`java${TAB}script:x`],
    ["data:text/html,x"],
    ["vbscript:x"],
    ["file:///etc/passwd"],
    ["mailto:a@h"],
    ["tel:123"],
    ["blob:x"],
    ["filesystem:x"],
    ["about:blank"],
    ["ws:h"],
    ["wss:h"],
    ["ftp:h"],
    ["http:h"],
    ["HTTPS://h"],
    ["//h"],
    ["\\\\h"],
    ["x-custom://h"],
    ["&#104;ttps://h"],
    [`https${FULLWIDTH_COLON}//h`],
    ["&sol;&sol;h"],
    ["&amp;amp;amp;amp;amp;"],
  ])("a parameter that is a URL is refused: %p", (value) => {
    expectRefused("confluence-storage", macro("panel", param("title", value)), true);
  });

  test.each([
    ["Note: x"],
    ["Warning: check the logs"],
    ["Step 1: deploy"],
    ["key:value"],
    ["x-custom:no-slashes"],
    ["a/b//c"],
    ["/browse"],
  ])("a parameter with a colon but no real URL scheme is allowed: %p", (value) => {
    expectAllowed("confluence-storage", macro("panel", param("title", value)));
  });

  test("storage: a parameter that opens inside another is refused; a self-closing one is checked", () => {
    expectRefused(
      "confluence-storage",
      macro(
        "panel",
        `<ac:parameter ac:name="x"><ac:parameter ac:name="y">a</ac:parameter></ac:parameter>`,
      ),
      true,
    );
    expectAllowed("confluence-storage", macro("panel", `<ac:parameter ac:name="x"/>`));
    expectAllowed("confluence-storage", macro("jira", `<ac:parameter ac:name="url"/>`));
  });

  test("storage: a jira default parameter is refused when non-empty (adversarial review)", () => {
    const def = (inner: string): string =>
      `<ac:structured-macro ac:name="jira">${inner}</ac:structured-macro>`;
    // The review's fixture: a relative issue-navigator URL in ac:default-parameter, which neither
    // the URL rule nor the tripwire sees.
    expectRefused(
      "confluence-storage",
      def(
        "<ac:default-parameter>/sr/jira.issueviews:searchrequest-xml/1/x.xml</ac:default-parameter>",
      ),
      true,
    );
    expectRefused(
      "confluence-storage",
      def("<ac:default-parameter>ENG-1</ac:default-parameter>"),
      true,
    );
    expectRefused(
      "confluence-storage",
      def(`<ac:parameter ac:name="">/x.xml</ac:parameter>`),
      true,
    );
    expectRefused("confluence-storage", def("<ac:parameter>/x.xml</ac:parameter>"), true);
    expectRefused(
      "confluence-storage",
      def("<x:DEFAULT-PARAMETER>/x.xml</x:DEFAULT-PARAMETER>"),
      true,
    );
    // A default parameter is also a parameter everywhere: its text gets the URL rule.
    expectRefused(
      "confluence-storage",
      macro("panel", "<ac:default-parameter>//h</ac:default-parameter>"),
      true,
    );
    // Twins.
    expectAllowed("confluence-storage", def("<ac:default-parameter></ac:default-parameter>"));
    expectAllowed("confluence-storage", def(param("key", "ENG-1")));
    expectAllowed(
      "confluence-storage",
      macro("anchor", "<ac:default-parameter>top</ac:default-parameter>"),
    );
    expectAllowed(
      "confluence-storage",
      macro("anchor", `<ac:parameter ac:name="">top</ac:parameter>`),
    );
  });

  test("SVG rules run in every markup format (adversarial review)", () => {
    const all = [
      "outlook-html",
      "confluence-storage",
      "obsidian-markdown",
      "drive-markup",
    ] as const;
    for (const format of all) {
      expectRefused(format, String.raw`<svg><rect mask="u\72l(https://h/x.png)"/></svg>`, true);
      expectRefused(
        format,
        `<svg><image href="x.png"><set attributeName="href" to="https://h/p.png"/></image></svg>`,
        true,
      );
      expectRefused(format, "<svg><foreignObject><p>x</p></foreignObject></svg>", true);
      expectRefused(format, `<svg><rect mask="image-set('x.png' 1x)"/></svg>`, true);
      // Inside a nested view too.
      expectRefused(format, String.raw`<a title="<rect fill='u\72l(//h)'/>">`, true);
      expectRefused(format, `<a title="<set attributeName='href' to='x'/>">`, true);
      // Twins.
      expectAllowed(format, `<svg><rect fill="red" mask="none"/></svg>`);
      expectAllowed(format, `<img alt="Image (1) and src (2)">`);
      expectAllowed(format, `<svg><animate attributeName="opacity" to="1"/></svg>`);
    }
    // The `#` relaxation stays Drive-only.
    expectAllowed("drive-markup", `<svg><rect fill="url(#g)"/></svg>`);
    for (const format of ["outlook-html", "confluence-storage", "obsidian-markdown"] as const) {
      expectRefused(format, `<svg><rect fill="url(#g)"/></svg>`, true);
    }
  });

  test("a non-empty xml:base (any *:base attribute) is refused (adversarial review)", () => {
    const all = [
      "outlook-html",
      "confluence-storage",
      "obsidian-markdown",
      "drive-markup",
    ] as const;
    for (const format of all) {
      expectRefused(format, `<svg xml:base="https://h/"><image href="x.png"/></svg>`, true);
      expectRefused(format, `<p xml:base="/">x</p>`, true);
      expectRefused(format, `<p BASE="a">x</p>`, true);
      expectAllowed(format, `<svg xml:base=""><image href="x.png"/></svg>`);
      expectAllowed(format, `<svg xml:lang="en"><image href="x.png"/></svg>`);
    }
  });

  test("Obsidian: a mermaid fence holding a URL is refused (coordinator ruling)", () => {
    const BT = "\x60\x60\x60";
    const fence = (open: string, body: string, close = open.slice(0, 3)): string =>
      `# Note${LF}${open}${LF}${body}${LF}${close}${LF}after`;
    const refused = [
      fence(`${BT}mermaid`, `graph TD${LF}A-->B${LF}click A "https://h/x"`),
      fence(`${BT}MERMAID`, 'graph TD; A-->B; click A href "//h"'),
      fence("~~~mermaid", 'graph TD; A[x]; click A "javascript:alert(1)"'),
      fence(`${BT}  Mermaid`, "graph TD; A[<img src='x.png'>]; B[\"data:x\"]"),
      fence(`> ${BT}mermaid`, `> click A "http://h"`, `> ${BT}`),
      // Unclosed: the body runs to the end of the note.
      `${BT}mermaid${LF}graph TD; click A "https://h"`,
      // Fullwidth spelling of the info string folds.
      fence(`${BT}${String.fromCodePoint(0xff4d)}ermaid`, 'click A "https://h"'),
      // A longer fence is closed only by a run at least as long.
      `${BT}${"\x60"}mermaid${LF}a${LF}${BT}${LF}click A "https://h"${LF}${BT}${"\x60"}`,
    ];
    for (const text of refused) expectRefused("obsidian-markdown", text, true);
    const allowed = [
      fence(`${BT}mermaid`, `graph TD${LF}A-->B${LF}B-->C: label`),
      fence(`${BT}mermaid`, `sequenceDiagram${LF}Alice->>Bob: Hello`),
      // A non-mermaid fence with a URL (a link-like string is not an image).
      fence(`${BT}js`, 'const u = "https://h";'),
      // The URL is after the mermaid fence closes.
      `${fence(`${BT}mermaid`, "graph TD; A-->B")}${LF}[link](https://h)`,
    ];
    for (const text of allowed) expectAllowed("obsidian-markdown", text);
  });

  test("Drive: the file name also decides the scan (coordinator ruling)", () => {
    const PIXEL = "<img src=//h>";
    /** How Task 5 composes the Drive row with the name rule. */
    const refused = (mimeType: unknown, name: unknown, content: string): boolean => {
      return driveContentFormats(mimeType, name).some((format) =>
        remoteContentIn(format, content, { tripwire: false }),
      );
    };
    for (const name of [
      "report.html",
      "report.HTM",
      "a.xhtml",
      "logo.SVG",
      "feed.xml",
      "page.mht",
      "page.mhtml",
      "report.html.",
      "report.html ",
      `report.ht${ZWSP}ml`,
      `report${String.fromCodePoint(0xff0e)}html`,
    ]) {
      expect(driveContentFormats("text/plain", name)).toEqual(["drive-markup"]);
      expect(driveContentFormats(undefined, name)).toEqual(["drive-markup"]);
      expect(refused("text/plain", name, PIXEL)).toBe(true);
    }
    for (const name of ["notes.md", "NOTES.MD", "notes.md."]) {
      expect(driveContentFormats(undefined, name)).toEqual(["obsidian-markdown"]);
      expect(refused("text/plain", name, "![x](https://h/p.gif)")).toBe(true);
      expect(refused("text/plain", name, "[x](https://h)")).toBe(false);
    }
    // A markup type does not hide a Markdown name: both scans run (final review item 4).
    expect(driveContentFormats("text/html", "notes.md")).toEqual([
      "drive-markup",
      "obsidian-markdown",
    ]);
    expect(refused("text/html", "notes.md", "![](https://h/p.gif)")).toBe(true);
    expect(refused("TEXT/HTML; charset=UTF-8", "notes.md. ", "![](https://h/p.gif)")).toBe(true);
    expect(refused("image/svg+xml", "logo.md", "<svg><rect/></svg>")).toBe(false);
    // A markup name and a markup type need the one scan only.
    expect(driveContentFormats("text/html", "page.html")).toEqual(["drive-markup"]);
    // A non-string name calls for every scan; an absent one decides nothing.
    expect(driveContentFormats("text/plain", 42)).toEqual(["drive-markup", "obsidian-markdown"]);
    expect(driveContentFormats("text/plain", null)).toEqual(["drive-markup", "obsidian-markdown"]);
    expect(driveContentFormats("text/plain", undefined)).toEqual([]);
    // Not scanned: clean type and a name with no markup or Markdown extension.
    for (const name of ["report.txt", "data.csv", "html", "x.html.txt", "md", "x.mdx"]) {
      expect(driveContentFormats("text/plain", name)).toEqual([]);
      expect(refused("text/plain", name, PIXEL)).toBe(false);
    }
  });

  test("a style closed only in HTML's view (the closer inside a comment) is refused", () => {
    expectRefused("outlook-html", "<style>p{}<!-- </style> -->", true);
    expectRefused("outlook-html", `<style>p{}<a title="</style>">`, true);
  });

  test("Obsidian: a two-backtick run is not a fence; an unsettled mermaid body is refused", () => {
    expectAllowed("obsidian-markdown", `\x60\x60mermaid${LF}click A "https://h"${LF}\x60\x60`);
    expectRefused(
      "obsidian-markdown",
      `\x60\x60\x60mermaid${LF}&amp;amp;amp;amp;amp;${LF}\x60\x60\x60`,
      true,
    );
  });

  test("storage: input that does not tokenize is refused", () => {
    expectRefused("confluence-storage", "<p", true);
  });
});

describe("remoteContentIn: a raw-text element opened inside another raw-text element", () => {
  test("a script start inside a style is refused even with the tripwire off (nesting is never needed)", () => {
    const nested = "<style><script>1</script></style>";
    expect(remoteContentIn("outlook-html", nested, { tripwire: false })).toBe(true);
    expect(remoteContentIn("drive-markup", nested, { tripwire: false })).toBe(true);
  });

  test("a plain style element with inert CSS is not refused for its shape", () => {
    expect(
      remoteContentIn("outlook-html", "<style>p{color:red}</style>", { tripwire: false }),
    ).toBe(false);
  });
});
