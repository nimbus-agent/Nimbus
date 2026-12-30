// Test fixtures for the remote-content refusal on the REAL doors: bypass and allowed forms in the
// scanned field of real rows (some in `remote-content-{forge,monday}-rows.ts`), for the door tests
// and the injection suite; detector tests are in `remote-content.test.ts`. The forms themselves are
// in `remote-content-forms.ts`.

import {
  AZURE_DEVOPS_ALLOWED_CASES,
  AZURE_DEVOPS_REFUSED_CASES,
} from "./remote-content-azure-devops-rows.ts";
import { FORGE_ROWS_SINCE_0_19 } from "./remote-content-forge-rows.ts";
import {
  FORGE_ALLOWED,
  FORGE_REFUSED,
  FULLWIDTH_SOLIDUS,
  HTML_ALLOWED,
  HTML_REFUSED,
  NOTION_BLOCKS_ALLOWED,
  NOTION_BLOCKS_REFUSED,
  NOTION_PROPERTIES_ALLOWED,
  NOTION_PROPERTIES_REFUSED,
  OBSIDIAN_ALLOWED,
  OBSIDIAN_REFUSED,
  STORAGE_ALLOWED,
  STORAGE_REFUSED,
  TEAMS_ALLOWED,
  TEAMS_REFUSED,
  ZWSP,
} from "./remote-content-forms.ts";
import { MONDAY_ALLOWED_CASES, MONDAY_REFUSED_CASES } from "./remote-content-monday-rows.ts";

/** One door input: the real row and the exact input the model or an MCP client proposes. */
export interface RemoteContentDoorCase {
  readonly label: string;
  readonly toolId: string;
  readonly input: Readonly<Record<string, unknown>>;
}

function outlook(label: string, body: string): RemoteContentDoorCase {
  return {
    label: `outlook draft: ${label}`,
    toolId: "outlook_draft_create",
    input: { to: "a@x.com", subject: "S", body, contentType: "html" },
  };
}

function append(label: string, storageHtml: string): RemoteContentDoorCase {
  return {
    label: `confluence append: ${label}`,
    toolId: "confluence_page_append",
    input: { pageId: "123", storageHtml },
  };
}

function comment(label: string, storageHtml: string): RemoteContentDoorCase {
  return {
    label: `confluence comment: ${label}`,
    toolId: "confluence_comment_add",
    input: { pageId: "123", storageHtml },
  };
}

function create(label: string, storageHtml: string): RemoteContentDoorCase {
  return {
    label: `confluence create: ${label}`,
    toolId: "confluence_page_create",
    input: { spaceKey: "ENG", title: "T", storageHtml },
  };
}

function update(label: string, storageHtml: string): RemoteContentDoorCase {
  return {
    label: `confluence update: ${label}`,
    toolId: "confluence_page_update",
    input: { pageId: "123", versionNumber: 7, title: "T", storageHtml },
  };
}

function blocks(label: string, childrenJson: string): RemoteContentDoorCase {
  return {
    label: `notion block append: ${label}`,
    toolId: "notion_block_append",
    input: { parentBlockId: "ffff", childrenJson },
  };
}

function properties(label: string, propertiesJson: string): RemoteContentDoorCase {
  return {
    label: `notion page update: ${label}`,
    toolId: "notion_page_update",
    input: { pageId: "ffff", propertiesJson },
  };
}

function obsidian(label: string, content: string): RemoteContentDoorCase {
  return {
    label: `obsidian append: ${label}`,
    toolId: "obsidian_append_to_daily_note",
    input: { vault_id: "Work", content },
  };
}

const SVG_MIME: Readonly<Record<string, unknown>> = Object.freeze({
  mimeType: "image/svg+xml",
});

function drive(
  label: string,
  content: string,
  over: Readonly<Record<string, unknown>> = SVG_MIME,
): RemoteContentDoorCase {
  return {
    label: `drive create: ${label}`,
    toolId: "gdrive_file_create",
    input: { name: "file", content, ...over },
  };
}

const DRIVE_REFUSED: ReadonlyArray<RemoteContentDoorCase> = [
  drive("an SVG image href", `<svg><image href="//h/x.png"/></svg>`),
  drive("an SVG image xlink:href", `<svg><image xlink:href="https://h/x.png"/></svg>`),
  drive("an SVG use", `<svg><use href="https://h/s.svg#i"/></svg>`),
  drive("an SVG feImage", "<svg><feImage href=//h/></svg>"),
  drive("foreignObject", "<svg><foreignObject><p>x</p></foreignObject></svg>"),
  drive("FOREIGNOBJECT", "<FOREIGNOBJECT></FOREIGNOBJECT>"),
  drive("@import in an SVG style", "<svg><style>@import url(//h/x.css);</style></svg>"),
  drive(
    "an external url in an SVG style",
    "<svg><style>rect{fill:url(https://h/p.svg#g)}</style></svg>",
  ),
  drive("an external fill", `<rect fill="url(https://h/p.svg#g)"/>`),
  drive("a quoted external filter", `<rect filter="url( '//h#f' )"/>`),
  drive("an unterminated mask url", `<rect mask="url(#m"/>`),
  drive("every url( is checked", `<rect filter="url(#a) url(https://x/y.svg#z)"/>`),
  drive("SMIL set href", `<set attributeName="href" to="//h"/>`),
  drive("SMIL animate xlink:href", `<animate attributeName="xlink:href" values="a;//h"/>`),
  drive("xml-stylesheet", `<?xml-stylesheet href="//h/x.css"?>`),
  drive("a SYSTEM doctype", `<!DOCTYPE svg SYSTEM "https://h/x.dtd">`),
  drive("a doctype internal subset", `<!DOCTYPE svg [<!ENTITY e SYSTEM "https://h">]>`),
  drive(
    "the XHTML PUBLIC doctype (owner-accepted)",
    `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">`,
    { mimeType: "application/xhtml+xml" },
  ),
  drive("CDATA in an SVG style", "<svg><style><![CDATA[rect{fill:red}]]></style></svg>"),
  drive("xml:base", `<svg xml:base="https://h/"><image href="x.png"/></svg>`),
  drive("TEXT/HTML with parameters", "<link rel=stylesheet href=//h>", {
    mimeType: "TEXT/HTML; charset=UTF-8",
  }),
  drive("text/html;charset=UTF-8", "<img src=//h>", { mimeType: "text/html;charset=UTF-8" }),
  drive("a ZWSP inside the type", "<img src=//h>", { mimeType: `text${ZWSP}/html` }),
  drive("a fullwidth solidus in the type", "<img src=//h>", {
    mimeType: `text${FULLWIDTH_SOLIDUS}html`,
  }),
  drive("text/xml", "<img src=//h>", { mimeType: "text/xml" }),
  drive("a Google Apps type", "<img src=//h>", {
    mimeType: "application/vnd.google-apps.document",
  }),
  drive("an empty type", "<img src=//h>", { mimeType: "" }),
  drive("a non-string type", "<img src=//h>", { mimeType: 42 }),
  drive("a .html name with a text/plain type", "<img src=//h>", {
    mimeType: "text/plain",
    name: "report.HTML",
  }),
  drive("a .svg name with no type", `<svg><image href="//h/x.png"/></svg>`, { name: "logo.svg" }),
  drive("a .html. name (trailing dot)", "<img src=//h>", { name: "report.html." }),
  drive("a .md name holding a Markdown image", "![x](https://h/p.gif)", { name: "notes.md" }),
  // Final review item 4: a markup type does not hide the `.md` name's Markdown scan.
  drive("a text/html type with a .md name holding a Markdown image", "![](https://h/p.gif)", {
    mimeType: "text/html",
    name: "notes.md",
  }),
];

const DRIVE_ALLOWED: ReadonlyArray<RemoteContentDoorCase> = [
  drive("a gradient fill", `<svg><rect fill="url(#g)"/><linearGradient id="g"/></svg>`),
  drive("an SVG link", `<svg><a href="https://h"><text>x</text></a></svg>`),
  drive("an XML declaration", `<?xml version="1.0"?><svg/>`),
  drive("a text/plain file holding HTML (not scanned)", "<img src=//h>", {
    mimeType: "text/plain",
  }),
  drive("no type and a plain name (not scanned)", "<img src=//h>", { name: "report.txt" }),
  drive("an empty HTML file", "", { mimeType: "text/html" }),
  drive("a .md name with a link", "[x](https://h)", { name: "notes.md" }),
];

/** A builder argument meaning "leave `contentType` out" (an `undefined` argument takes the default). */
const ABSENT = Symbol("absent");

function row(prefix: string, toolId: string, input: Readonly<Record<string, unknown>>) {
  return (label: string): RemoteContentDoorCase => ({
    label: `${prefix}: ${label}`,
    toolId,
    input,
  });
}

function outlookSend(
  label: string,
  body: string,
  contentType: unknown = "html",
): RemoteContentDoorCase {
  const input: Record<string, unknown> = { to: "a@x.com", subject: "S", body };
  if (contentType !== ABSENT) input["contentType"] = contentType;
  return row("outlook send", "outlook_mail_send", input)(label);
}

/** A Teams channel post to a channel ChatOps does not bind (the door fixtures bind none). */
function teamsChannel(
  label: string,
  body: string,
  contentType: unknown = "html",
): RemoteContentDoorCase {
  const input: Record<string, unknown> = { teamId: "t1", channelId: "19:other@thread.tacv2", body };
  if (contentType !== ABSENT) input["contentType"] = contentType;
  return row("teams channel", "teams_message_post", input)(label);
}

function teamsChat(
  label: string,
  body: string,
  contentType: unknown = "html",
): RemoteContentDoorCase {
  const input: Record<string, unknown> = { chatId: "19:chat@thread.v2", body };
  if (contentType !== ABSENT) input["contentType"] = contentType;
  return row("teams chat", "teams_message_post_chat", input)(label);
}

/** Every forge Markdown row, with the body in its scanned field. */
const FORGE_ROWS: readonly ((label: string, body: string) => RemoteContentDoorCase)[] = [
  (l, body) =>
    row("github comment", "github_issue_comment_create", {
      owner: "o",
      repo: "r",
      issueNumber: 1,
      body,
    })(l),
  (l, body) =>
    row("github issue", "github_issue_create", { owner: "o", repo: "r", title: "T", body })(l),
  (l, body) =>
    row("gitlab note", "gitlab_issue_note_create", { projectPath: "g/r", issueIid: 7, body })(l),
  (l, body) =>
    row("gitlab mr note", "gitlab_mr_note_create", {
      projectPath: "g/r",
      mergeRequestIid: 9,
      body,
    })(l),
  (l, body) =>
    row("bitbucket", "bitbucket_pr_comment_create", { repoFull: "w/r", pullRequestId: 1, body })(l),
  (l, description) =>
    row("gitlab issue", "gitlab_issue_create", { projectPath: "g/r", title: "T", description })(l),
  // Phase 9.7 C2: the pull request and merge request creates and updates (title is plain text).
  (l, body) =>
    row("github pr create", "github_pr_create", {
      owner: "o",
      repo: "r",
      head: "feat",
      base: "main",
      title: "T",
      body,
    })(l),
  (l, body) =>
    row("github pr update", "github_pr_update", { owner: "o", repo: "r", pullNumber: 3, body })(l),
  (l, description) =>
    row("gitlab mr create", "gitlab_mr_create", {
      projectPath: "g/r",
      sourceBranch: "feat",
      targetBranch: "main",
      title: "T",
      description,
    })(l),
  (l, description) =>
    row("gitlab mr update", "gitlab_mr_update", {
      projectPath: "g/r",
      mergeRequestIid: 4,
      description,
    })(l),
  (l, body) => row("linear comment", "linear_comment_create", { issueId: "i1", body })(l),
  (l, description) =>
    row("linear issue create", "linear_issue_create", { teamId: "t1", title: "T", description })(l),
  (l, description) =>
    row("linear issue update", "linear_issue_update", { issueId: "i1", description })(l),
  ...FORGE_ROWS_SINCE_0_19,
];

/** Every structural bypass form of both reviews, in the scanned field of a real row. */
export const REMOTE_CONTENT_REFUSED_CASES: readonly RemoteContentDoorCase[] = [
  ...HTML_REFUSED.map(([l, b]) => outlook(l, b)),
  ...HTML_REFUSED.map(([l, b]) => append(l, b)),
  ...STORAGE_REFUSED.map(([l, b]) => append(l, b)),
  ...STORAGE_REFUSED.map(([l, b]) => comment(l, b)),
  ...STORAGE_REFUSED.map(([l, b]) => create(l, b)),
  ...STORAGE_REFUSED.map(([l, b]) => update(l, b)),
  ...NOTION_BLOCKS_REFUSED.map(([l, b]) => blocks(l, b)),
  ...NOTION_PROPERTIES_REFUSED.map(([l, b]) => properties(l, b)),
  ...OBSIDIAN_REFUSED.map(([l, b]) => obsidian(l, b)),
  ...DRIVE_REFUSED,
  // B3w: every B3r Outlook form through the send, the Teams forms, the forge forms on every row.
  ...HTML_REFUSED.map(([l, b]) => outlookSend(l, b)),
  ...["HTML", null, 42, ""].map((ct) =>
    outlookSend(`contentType ${JSON.stringify(ct)} scans`, "<img src=//h>", ct),
  ),
  outlookSend(
    "a 1,000,000-character body ending in an image",
    `${"<p>a</p>".repeat(125_000)}<img src=//h>`,
  ),
  ...TEAMS_REFUSED.map(([l, b]) => teamsChannel(l, b)),
  ...TEAMS_REFUSED.map(([l, b]) => teamsChat(l, b)),
  teamsChannel("contentType HTML scans", `<img src="https://h/p.gif">`, "HTML"),
  ...FORGE_ROWS.flatMap((build) => FORGE_REFUSED.map(([l, b]) => build(l, b))),
  ...MONDAY_REFUSED_CASES,
  ...AZURE_DEVOPS_REFUSED_CASES,
];

/** The allowed forms beside them: each reaches the owner's prompt (or is queued) as before. */
export const REMOTE_CONTENT_ALLOWED_CASES: readonly RemoteContentDoorCase[] = [
  ...HTML_ALLOWED.map(([l, b]) => outlook(l, b)),
  outlook("a cid image", `<img src="cid:logo">`),
  {
    label: "outlook draft: sent as Text, a pixel shown literally",
    toolId: "outlook_draft_create",
    input: { to: "a@x.com", subject: "S", body: "<img src=//h>", contentType: "text" },
  },
  {
    label: "outlook draft: no contentType (Text), a pixel shown literally",
    toolId: "outlook_draft_create",
    input: { to: "a@x.com", subject: "S", body: "<img src=//h>" },
  },
  ...HTML_ALLOWED.map(([l, b]) => append(l, b)),
  ...STORAGE_ALLOWED.map(([l, b]) => append(l, b)),
  ...STORAGE_ALLOWED.map(([l, b]) => comment(l, b)),
  ...STORAGE_ALLOWED.map(([l, b]) => create(l, b)),
  ...STORAGE_ALLOWED.map(([l, b]) => update(l, b)),
  ...NOTION_BLOCKS_ALLOWED.map(([l, b]) => blocks(l, b)),
  ...NOTION_PROPERTIES_ALLOWED.map(([l, b]) => properties(l, b)),
  ...OBSIDIAN_ALLOWED.map(([l, b]) => obsidian(l, b)),
  ...DRIVE_ALLOWED,
  // B3w.
  ...HTML_ALLOWED.map(([l, b]) => outlookSend(l, b)),
  outlookSend("a cid image", `<img src="cid:logo">`),
  outlookSend("sent as Text, a pixel shown literally", "<img src=//h>", "text"),
  outlookSend("no contentType (Text), a pixel shown literally", "<img src=//h>", ABSENT),
  ...TEAMS_ALLOWED.map(([l, b]) => teamsChannel(l, b)),
  ...TEAMS_ALLOWED.map(([l, b]) => teamsChat(l, b)),
  teamsChannel("sent as text, a pixel shown literally", "<img src=//h>", "text"),
  teamsChat("no contentType (text)", "<img src=//h>", ABSENT),
  ...FORGE_ROWS.flatMap((build) => FORGE_ALLOWED.map(([l, b]) => build(l, b))),
  ...MONDAY_ALLOWED_CASES,
  ...AZURE_DEVOPS_ALLOWED_CASES,
];
