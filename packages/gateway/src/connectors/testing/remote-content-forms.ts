// The text of the bypass and allowed forms that `remote-content-fixtures.ts` puts into the scanned
// field of real rows, one list per format. Invisible, bidi and fullwidth characters are built from
// code points, never written literally.

const cp = (n: number): string => String.fromCodePoint(n);
const VT = cp(0x0b);
const LF = cp(0x0a);
const TAB = cp(0x09);
export const ZWSP = cp(0x200b);
const FULLWIDTH_QUOTE = cp(0xff02);
const FULLWIDTH_COLON = cp(0xff1a);
export const FULLWIDTH_SOLIDUS = cp(0xff0f);
const FULLWIDTH_BANG = cp(0xff01);
const BACKTICKS = "\x60\x60\x60";

function macro(name: string, inner: string): string {
  return `<ac:structured-macro ac:name="${name}">${inner}</ac:structured-macro>`;
}

function param(name: string, value: string): string {
  return `<ac:parameter ac:name="${name}">${value}</ac:parameter>`;
}

function threeDeep(leaf: string): string {
  return `[{"toggle":{"rich_text":[],"children":[{"bulleted_list_item":{"rich_text":[],"children":[${leaf}]}}]}}]`;
}

const ESCAPED_URL = String.raw`p{background:u\72l(//h)}`;
const ESCAPED_IMPORT = String.raw`p{background:@\69mport "//h/x.css"}`;

/** HTML bypass forms, each refused in an Outlook HTML draft AND in Confluence storage. */
export const HTML_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["a `>` in a quoted value", `<a title="x>"><link href=//h>`],
  ['a `"` in a single-quoted value', `<a b='"'><base href=//h>`],
  ["VT is not whitespace", `<a b=${VT}"x><link href=//h>">`],
  ["a fullwidth quote", `<a b=${FULLWIDTH_QUOTE}c><link href=//h>${FULLWIDTH_QUOTE}>`],
  ["a split tag", "<im<link href=//h>g>"],
  ["a tag inside a tag", "<a <base href=//h>>"],
  ["a tag inside a quoted value", `<a title="<base href=//h>">`],
  ["`/` as a separator", "<link/href=//h>"],
  ["upper case", "<LINK HREF=//h>"],
  ["mixed case", "<LiNk>"],
  ["newlines in a tag", `<link${LF}${TAB}href${LF}=${LF}"//h">`],
  ["end of input in a tag", "<p"],
  ["end of input in a comment", "<!-- x"],
  ["a base element with a relative href", "<base href=x/>"],
  ["a conditional comment", "<!--[if mso]><link href=//h><![endif]-->"],
  ["an Outlook conditional cid image", `<!--[if mso]><img src="cid:x"><![endif]-->`],
  ["a processing instruction holding `<`", `<?x a="<img"?>`],
  ["VML fill", `<v:fill src="//h"/>`],
  ["table background", "<table background=//h></table>"],
  ["video poster", "<video poster=//h></video>"],
  ["a relative srcset", `<img srcset="a.png 1x">`],
  ["srcset hiding an external URL", `<img srcset="a.png 1x, //h 2x">`],
  ["picture source srcset", `<picture><source srcset="a.png"></picture>`],
  ["an SVG image", "<svg><image href=//h/></svg>"],
  ["an SVG use", `<svg><use xlink:href="//h#x"/></svg>`],
  ["meta refresh", `<meta http-equiv=refresh content="0;url=//h">`],
  ["an iframe", "<iframe src=x></iframe>"],
  ["an object", "<object data=x></object>"],
  ["an embed", "<embed src=x>"],
  ["a script", "<script></script>"],
  ["@import in a style element", "<style>@import 'x.css'</style>"],
  ["an escaped url in a style element", String.raw`<style>p{background:u\72l(x)}</style>`],
  ["a comment-split url in a style element", "<style>p{background:u/**/rl(x)}</style>"],
  ["escapes forming a comment opener", String.raw`<p style="color:red \2f\2a">`],
  [
    "escapes forming a comment around image()",
    String.raw`<p style="\2f\2a x image('https://x') x \2a\2f">`,
  ],
  [
    "a comment in a string hiding url(",
    `<p style='content:"/*";background:url(//h);content:"*/"'>`,
  ],
  ["image-set in a style attribute", `<p style="background-image:image-set('//h' 1x)">`],
  ["behavior in a style attribute", `<p style="behavior:url(x.htc)">`],
  ["ping", "<a href=x ping=//h>x</a>"],
  ["an event handler", `<p onclick="x">`],
  ["&sol; slashes", `<img src="&sol;&sol;h/x">`],
  ["an entity in the scheme", `<img src="&#104;ttps://h">`],
  ["a line feed inside javascript:", `<img src="java${LF}script:alert(1)">`],
  ["data:", `<img src="data:image/png;base64,AAAA">`],
  ["a fullwidth colon", `<img src="https${FULLWIDTH_COLON}//h">`],
  ["a zero-width space between the slashes", `<img src="/${ZWSP}/h">`],
  ["an absolute tracking pixel", "<p>hi<img src=https://h/p.gif></p>"],
  ["an unclosed style", "<style>p{color:red}"],
  ["an unclosed title", "<title>x"],
  ["a fake </style> closer (VT), closed later", `<style>p{}</style${VT}>${ESCAPED_URL}</style>`],
  [
    "a fake </style> closer (ZWSP), closed later",
    `<style>p{}</style${ZWSP}>${ESCAPED_URL}</style>`,
  ],
  ["a fake </x:style> closer", `<style>p{}</x:style>${ESCAPED_IMPORT}</style>`],
  ["a fake </style> closer, never closed", `<style>p{}</style${VT}>${ESCAPED_URL}`],
  ["an HTML closer inside an attribute", `<style>p{}<a title="</style>">${ESCAPED_URL}</style>`],
  ["CSS only HTML's view reads", `<style><a b=x}${ESCAPED_URL}></a></style>`],
  ["nested raw-text elements", "<style><style>p{}</style></style>"],
  ["an SVG mask with an escaped url", String.raw`<svg><rect mask="u\72l(https://h/x.png)"/></svg>`],
  [
    "SMIL setting an href",
    `<svg><image href="x.png"><set attributeName="href" to="https://h/p.png"/></image></svg>`,
  ],
  ["foreignObject", "<svg><foreignObject><p>x</p></foreignObject></svg>"],
  ["a fragment url outside Drive", `<svg><rect fill="url(#g)"/></svg>`],
  ["xml:base", `<svg xml:base="https://h/"><image href="x.png"/></svg>`],
  ["17 openers in one tag", `<a title="${"<b>".repeat(17)}">`],
];

/** HTML forms allowed in an Outlook HTML draft AND in Confluence storage. */
export const HTML_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["a link", `<a href="https://h">x</a>`],
  ["a protocol-relative link", "<a href=//h>x</a>"],
  ["a less-than in text", "<p>a < b</p>"],
  ["a plain comment", "<!-- note -->"],
  ["a colour style", `<p style="color:red">x</p>`],
  ["a relative image", `<img src="/wiki/download/attachments/1/x.png">`],
  ["a closed style element", "<style>p{color:red}</style><p>x</p>"],
  ["an alt text with parentheses", `<img src="x.png" alt="Image (1)">`],
];

/** Confluence-only refused forms (R5 and the review). */
export const STORAGE_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["an ri:url image", `<ac:image><ri:url ri:value="https://h/x.png"/></ac:image>`],
  ["an ri:url link", `<ac:link><ri:url ri:value="https://h"/></ac:link>`],
  ["a res:url element", `<ac:image><res:url xmlns:res="x" res:value="x.png"/></ac:image>`],
  ["the iframe macro", macro("iframe", "")],
  ["the widget macro", macro("widget", "")],
  ["the html macro", macro("html", "")],
  ["the rss macro", macro("rss", "")],
  ["the roadmap macro", macro("roadmap", "")],
  ["an unknown macro", macro("foo", "")],
  ["a macro without ac:name", "<ac:structured-macro></ac:structured-macro>"],
  ["the legacy ac:macro iframe", `<ac:macro ac:name="iframe"></ac:macro>`],
  ["a panel parameter holding a URL", macro("panel", param("x", "https://h"))],
  ["a panel title with a javascript: scheme", macro("panel", param("title", "JaVaScRiPt:x"))],
  ["a protocol-relative panel title", macro("panel", param("title", "//h"))],
  [
    "a jira url parameter",
    macro("jira", param("url", "https://h/sr/jira.issueviews:searchrequest-xml/1/x.xml")),
  ],
  ["a relative jira baseurl", macro("jira", param("baseurl", "/browse"))],
  ["an upper-case jira URL parameter", macro("jira", param("URL", "/x.xml"))],
  ["a jira title that is a URL", macro("jira", param("title", "https://h"))],
  [
    "a jira default parameter",
    macro(
      "jira",
      "<ac:default-parameter>/sr/jira.issueviews:searchrequest-xml/1/x.xml</ac:default-parameter>",
    ),
  ],
  ["an ADF extension", "<ac:adf-extension></ac:adf-extension>"],
  [
    "CDATA in an info macro's body",
    macro("info", "<ac:plain-text-body><![CDATA[<base href=//h>]]></ac:plain-text-body>"),
  ],
  ["bare CDATA holding markup", "<p><![CDATA[<base href=//h>]]></p>"],
  ["an absolute tenant image", `<img src="https://acme.atlassian.net/wiki/download/x.png">`],
  ["a cid image (no cid: in storage)", `<img src="cid:logo">`],
];

/** Confluence-only allowed forms. */
export const STORAGE_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["an attachment image", `<ac:image><ri:attachment ri:filename="x.png"/></ac:image>`],
  ["a page link", `<ac:link><ri:page ri:content-title="Runbook"/></ac:link>`],
  ["a user link", `<ac:link><ri:user ri:account-id="1"/></ac:link>`],
  [
    "an info macro with a rich-text body",
    macro("info", "<ac:rich-text-body><p>Hi</p></ac:rich-text-body>"),
  ],
  [
    "a jira macro by application link",
    macro(
      "jira",
      param("server", "System JIRA") + param("serverId", "a1b2") + param("key", "ENG-1"),
    ),
  ],
  ["a jira macro with JQL", macro("jira", param("jqlQuery", "project = ENG AND status = Open"))],
  [
    "a code macro whose CDATA holds an image (exempt)",
    macro("code", `<ac:plain-text-body><![CDATA[<img src="https://h">]]></ac:plain-text-body>`),
  ],
  ['a panel title "Note: x" (coordinator ruling)', macro("panel", param("title", "Note: x"))],
];

export const NOTION_BLOCKS_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["an embed nested three deep", threeDeep(`{"type":"embed","embed":{"url":"https://h"}}`)],
  [
    "an external image three deep",
    threeDeep(`{"type":"image","image":{"type":"external","external":{"url":"https://h"}}}`),
  ],
  ["a bookmark", `[{"type":"bookmark","bookmark":{"url":"https://h"}}]`],
  ["a video with its own url", `[{"video":{"url":"https://h"}}]`],
  [
    "a callout icon.external",
    `[{"callout":{"rich_text":[],"icon":{"external":{"url":"https://h"}}}}]`,
  ],
  [
    "a link_preview mention",
    `[{"paragraph":{"rich_text":[{"type":"mention","mention":{"type":"link_preview","link_preview":{"url":"https://h"}}}]}}]`,
  ],
  ["an upper-case Embed key", `[{"Embed":{"url":"https://h"}}]`],
  ["65 levels of nesting", `${"[".repeat(65)}${"]".repeat(65)}`],
  ["not JSON", "[{"],
  ["an object given as blocks", "{}"],
];

export const NOTION_BLOCKS_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["no blocks", "[]"],
  [
    "a file_upload image",
    `[{"type":"image","image":{"type":"file_upload","file_upload":{"id":"x"}}}]`,
  ],
  [
    "a text link",
    `[{"paragraph":{"rich_text":[{"type":"text","text":{"content":"x","link":{"url":"https://h"}}}]}}]`,
  ],
];

export const NOTION_PROPERTIES_REFUSED: ReadonlyArray<readonly [string, string]> = [
  [
    "an external file entry",
    `{"Files":{"files":[{"name":"x","type":"external","external":{"url":"https://h"}}]}}`,
  ],
  ["a JSON __proto__ key", `{"__proto__":{"external":{}}}`],
  ["an array given as properties", "[]"],
];

export const NOTION_PROPERTIES_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["no properties", "{}"],
  ["a url property", `{"Site":{"url":"https://h"}}`],
];

export const OBSIDIAN_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["an image with no alt", "![](https://h)"],
  ["a space before the URL", "![x]( https://h)"],
  ["an angle-bracket URL", "![x](<https://h>)"],
  ["a reference image", `![x][r]${LF}[r]: https://h`],
  ["a relative image", "![x](a.png)"],
  ["a URL as an embed target", "![[https://h]]"],
  ["a colon in an embed target", "![[a:b]]"],
  ["an absolute embed target", "![[/x]]"],
  ["an unterminated embed", "![[x"],
  ["an inline img", "<img src=//h>"],
  ["an inline iframe", "<iframe src=//h></iframe>"],
  ["an inline link element", "<link href=x>"],
  ["a fullwidth bang", `${FULLWIDTH_BANG}[](https://h)`],
  ["an escaped bang (stated)", String.raw`\![x](https://h)`],
  [
    "a mermaid click URL",
    `${BACKTICKS}mermaid${LF}graph TD${LF}click A "https://h/x"${LF}${BACKTICKS}`,
  ],
  ["an upper-case mermaid fence", `~~~MERMAID${LF}click A "//h"${LF}~~~`],
  ["an SVG mask with an escaped url", String.raw`<svg><rect mask="u\72l(https://h/x.png)"/></svg>`],
  ["a fake </style> closer", `<style>p{}</style${VT}>${ESCAPED_URL}</style>`],
];

export const OBSIDIAN_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["a note embed", "![[note]]"],
  ["a sized image embed", "![[img.png|200]]"],
  ["a link", "[link](https://h)"],
  ["an autolink", "<https://h>"],
  [
    "a mermaid diagram with labels",
    `${BACKTICKS}mermaid${LF}sequenceDiagram${LF}Alice->>Bob: Hello${LF}${BACKTICKS}`,
  ],
  ["plain text", "- standup done, see [notes](https://example.com/notes)"],
];

export const TEAMS_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["an external image", `<img src="https://h/p.gif">`],
  [
    "an absolute hosted-content URL",
    `<img src="https://graph.microsoft.com/v1.0/chats/1/messages/2/hostedContents/3/$value">`,
  ],
  ["an attachment", `<attachment id="1"></attachment>`],
  ["an upper-case attachment", "<ATTACHMENT id=1>"],
  ["a prefixed attachment", "<x:attachment></x:attachment>"],
  ["an attachment in a nested view", `<span <attachment id="1">>hello</span>`],
  ["a cid image (no cid: in Teams)", `<img src="cid:x">`],
  [
    "Teams emoji markup (stated over-refusal)",
    `<img itemtype="http://schema.skype.com/Emoji" src="https://statics.teams.cdn.office.net/x.png">`,
  ],
  ["the nested view", "<a <img src=//h>>"],
  ["a relative srcset", `<img srcset="a.png 1x">`],
  ["a style url", `<p style="background:url(x)">`],
  ["a comment holding markup", "<!-- <img src=//h> -->"],
  ["CDATA", "<![CDATA[x]]>"],
  ["an unclosed style", "<style>p{}"],
];

export const TEAMS_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["a relative hosted-content image", `<img src="../hostedContents/1/$value">`],
  ["a paragraph", "<p>hi</p>"],
  ["a link", `<a href="https://h">x</a>`],
];

const FENCE = "\x60\x60\x60";
const fenced = (lang: string, body: string): string =>
  `intro${LF}${FENCE}${lang}${LF}${body}${LF}${FENCE}${LF}after`;

export const FORGE_REFUSED: ReadonlyArray<readonly [string, string]> = [
  ["an image", "![](https://h/p.gif)"],
  ["a space before the URL", "![x]( https://h)"],
  ["an angle-bracket URL", "![x](<https://h>)"],
  ["a reference image", `![x][r]${LF}[r]: https://h`],
  ["a relative upload image", "![x](/uploads/abc/x.png)"],
  ["a relative image", "![x](x.png)"],
  ["an entity bang", "&#33;[x](https://h)"],
  ["a fullwidth bang", `${FULLWIDTH_BANG}[x](https://h)`],
  ["a zero-width space after the bang", `!${ZWSP}[x](https://h)`],
  ["an escaped bang (stated)", String.raw`\![x](https://h)`],
  ["an HTML image", `<img src="https://h">`],
  ["an upper-case HTML image", "<IMG SRC=//h>"],
  ["a picture source", `<picture><source srcset="https://h/x.png"></picture>`],
  ["a video", `<video src="https://h/v.mp4">`],
  ["a video poster", "<video poster=//h>"],
  ["an absolute same-host attachment", `<img src="https://github.com/user-attachments/assets/x">`],
  ["an image in details", "<details><summary>x</summary><img src=//h></details>"],
  ["an SVG image", "<svg><image href=//h/></svg>"],
  ["a relative image beside a stylesheet link", `<img src="/x"><link href=x.css>`],
  ["a vault embed (none on a forge)", "![[note]]"],
  ["a mermaid click", fenced("mermaid", `graph TD${LF}click A "https://h"`)],
  ["a plantuml include", fenced("plantuml", "!include https://h/x.puml")],
  ["an unclosed mermaid fence", `${FENCE}mermaid${LF}A-->B${LF}//h`],
  ["an include at a line start", "  ::include{file=https://h/x.md}"],
  ["an include after a blockquote marker", "> ::include{file=https://h/x}"],
  ["an entity-spelled include", "&#58;:include{file=x}"],
  ["an html fence holding an image (not exempt)", fenced("html", "<img src=//h>")],
  ["a code span holding an image", "see \x60![x](y)\x60"],
  ["Rust inner attributes (stated over-refusal)", fenced("rust", "#![allow(dead_code)]")],
];

export const FORGE_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ["a link", "[link](https://h)"],
  ["an autolink", "<https://h>"],
  ["a relative upload in raw HTML", `<img src="/uploads/abc/x.png">`],
  ["a details block", "<details><summary>a</summary>b</details>"],
  ["generics in prose", "Vec<T> and Map<K, V>"],
  ["a ts fence with a comparison", fenced("ts", "const a = b < c ? 1 : 2;")],
  ["a mermaid diagram with no URL", fenced("mermaid", "graph TD; A-->B")],
  ["a godot fence holding a URL (not a diagram fence)", fenced("godot", "// https://h")],
];
