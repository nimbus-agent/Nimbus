// The scan of model-written bodies for content that loads from elsewhere when the body is opened: which rows,
// which field, read as which format. `../model-write-refusals.ts` runs it in its own order.

import { nestedTextRefuses } from "../nested-text-refusals.ts";
import {
  driveContentFormats,
  type RemoteContentFormat,
  remoteContentIn,
} from "../remote-content.ts";
import { ownLookup } from "./own-lookup.ts";
import {
  htmlUnlessText,
  OPTIONAL,
  REQUIRED,
  refusesKeys,
  type ScannedKey,
} from "./text-scan-refusals.ts";

// ---------------------------------------------------------------------------------------------
// Remote content in model-written bodies (Phase 9.7 PRs B3r and B3w; owner rulings OR-B3-2,
// OR-B3r-1..4 and OR-B3w-1..3, and the coordinator's rulings on the reviews). A body that would
// load remote content when someone opens it (an external image, embed, frame, stylesheet,
// refresh or base URL) is refused on both doors with one fixed text that echoes nothing. Plain
// links stay allowed and are shown verbatim. The detectors are structural scans
// (`remote-content.ts`: a markup tokenizer, `JSON.parse` and a walk, a fixed `![` rule); they
// never strip or rewrite. Anything that does not tokenize, parse or settle is refused, and a
// throw inside the rule refuses too (fail closed, on the agent door as well).
//
// Scanned rows and fields (derived from the 0.5.0 connector source; pinned by
// `remote-content.sync.test.ts`):
//  - `outlook_draft_create` `body`, as Outlook HTML when `contentType` is present and not exactly
//    `"text"` (the connector sends `HTML` only for `"html"`; anything else present scans, fail
//    closed);
//  - `confluence_page_create`, `_update`, `_append` and `confluence_comment_add` `storageHtml`;
//  - `notion_block_append` `childrenJson` and `notion_page_update` `propertiesJson`;
//  - `obsidian_append_to_daily_note` `content` (Markdown, Mermaid fences included);
//  - `gdrive_file_create` `content` (OPTIONAL: unset or `""` makes an empty file and is not
//    scanned), when its `mimeType` is markup or its `name` ends in a markup extension
//    (`driveContentFormats`), and as Markdown for a `.md` name, whatever its type;
//  - (B3w) `outlook_mail_send` `body`, as Outlook HTML on the same rule as the draft (neither the model
//    nor, since AD3b, an agent is offered sends, owner ruling OR-B3w-1; the rule guards the owner's own doors);
//  - (B3w) `teams_message_post` and `teams_message_post_chat` `body`, as Teams HTML unless
//    `contentType` is absent or exactly `"text"`;
//  - (B3w) forge Markdown: `github_issue_comment_create` and `github_issue_create` (optional) `body`,
//    `gitlab_issue_note_create`, `gitlab_mr_note_create` and (PR 106) `bitbucket_pr_comment_create`
//    `body`, `gitlab_issue_create` `description` (optional), (C2) `github_pr_create`/`_update` `body`
//    and `gitlab_mr_create`/`_update` `description` (optional), Linear's `linear_comment_create` `body`
//    and `linear_issue_create`/`_update` `description` (optional); (0.19.0) the issue edits' body or
//    description, the review `body` and each `comments[].body`; (0.25.0) the triage `note`/`comment`; monday `body` as its HTML;
//    the Azure DevOps comment `body` and ticket `description`, as Markdown and, unless `format` is Markdown, as HTML.
// Not scanned (re-checked against 0.5.0): the Gmail, Fastmail, IMAP, ProtonMail and iCloud sends
// (text/plain), `gmail_draft_send` (a draft id only), Slack (the connector sends `text` only, no
// blocks; mrkdwn has no inline image), Discord (`content` only, no embeds), Jira (one plain ADF
// text node), plain-text bodies (Gmail and iCloud drafts, an Outlook draft or send sent as Text,
// every calendar body), titles and recipients, the Notion page create and comment text, a Drive
// file of a clean non-markup type and name, and before-state replies (never sent). The owner's own doors (ChatOps,
// tribal, workflows, `nimbus connector call`) do not run this rule (stated: OR-B3-2 names
// model-written content).
// ---------------------------------------------------------------------------------------------

export const REMOTE_CONTENT_REFUSAL =
  "the model cannot write a message, email, comment, draft, page, note or file that loads remote content (an external image, embed, frame or stylesheet) when it is opened; use a plain link instead";

/**
 * One scanned row: the field holding the body, and every format it is read as (none: not
 * scanned). The body is refused when ANY of them refuses.
 */
interface RemoteContentScan {
  readonly key: ScannedKey;
  readonly formats: (input: Readonly<Record<string, unknown>>) => readonly RemoteContentFormat[];
}

function own(input: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(input, key) ? input[key] : undefined;
}

/**
 * Rows 1, 10, 11 and 12: `format` unless `contentType` is absent or exactly `"text"` (W4; the
 * connectors send HTML only for `"html"`, so anything else present scans, fail closed).
 */
function htmlFormatsUnlessText(
  format: "outlook-html" | "teams-html",
): (input: Readonly<Record<string, unknown>>) => readonly RemoteContentFormat[] {
  return (input) => (htmlUnlessText(input) ? [format] : []);
}

/**
 * Row 9: the Drive create, by `mimeType` (R11) AND by `name` extension (coordinator rulings): every
 * scan either calls for, so a markup type does not hide a `.md` name.
 */
export function driveMarkupFormats(
  input: Readonly<Record<string, unknown>>,
): readonly RemoteContentFormat[] {
  return driveContentFormats(own(input, "mimeType"), own(input, "name"));
}

/** Azure DevOps reads a text as Markdown unless `format` says HTML; anything else is read as both. */
function azureTextFormats(
  input: Readonly<Record<string, unknown>>,
): readonly RemoteContentFormat[] {
  const format = own(input, "format");
  const markdown = format === undefined || format === "markdown";
  return markdown ? ["forge-markdown"] : ["forge-markdown", "tracker-html"];
}

const always = (format: RemoteContentFormat) => (): readonly RemoteContentFormat[] => [format];

/** The rows whose body the remote-content rule scans, the field and its format. */
const REMOTE_CONTENT_SCANNED: Readonly<Record<string, RemoteContentScan>> = {
  outlook_draft_create: { key: REQUIRED("body"), formats: htmlFormatsUnlessText("outlook-html") },
  confluence_page_create: { key: REQUIRED("storageHtml"), formats: always("confluence-storage") },
  confluence_page_update: { key: REQUIRED("storageHtml"), formats: always("confluence-storage") },
  confluence_page_append: { key: REQUIRED("storageHtml"), formats: always("confluence-storage") },
  confluence_comment_add: { key: REQUIRED("storageHtml"), formats: always("confluence-storage") },
  notion_block_append: { key: REQUIRED("childrenJson"), formats: always("notion-blocks") },
  notion_page_update: { key: REQUIRED("propertiesJson"), formats: always("notion-properties") },
  obsidian_append_to_daily_note: { key: REQUIRED("content"), formats: always("obsidian-markdown") },
  gdrive_file_create: { key: OPTIONAL("content"), formats: driveMarkupFormats },
  // B3w (owner ruling OR-B3r-3): sent Outlook mail, Teams HTML, and GitHub, GitLab and (owner
  // ruling OR-B3w-2) Linear Markdown.
  outlook_mail_send: { key: REQUIRED("body"), formats: htmlFormatsUnlessText("outlook-html") },
  teams_message_post: { key: REQUIRED("body"), formats: htmlFormatsUnlessText("teams-html") },
  teams_message_post_chat: { key: REQUIRED("body"), formats: htmlFormatsUnlessText("teams-html") },
  github_issue_comment_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  github_issue_create: { key: OPTIONAL("body"), formats: always("forge-markdown") },
  gitlab_issue_note_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  gitlab_mr_note_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  bitbucket_pr_comment_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  gitlab_issue_create: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  azure_devops_ticket_comment_add: { key: REQUIRED("body"), formats: azureTextFormats },
  azure_devops_ticket_create: { key: OPTIONAL("description"), formats: azureTextFormats },
  azure_devops_ticket_update: { key: OPTIONAL("description"), formats: azureTextFormats },
  monday_comment_add: { key: REQUIRED("body"), formats: always("tracker-html") },
  github_pr_create: { key: OPTIONAL("body"), formats: always("forge-markdown") },
  github_pr_update: { key: OPTIONAL("body"), formats: always("forge-markdown") },
  gitlab_mr_create: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  gitlab_mr_update: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  linear_comment_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  linear_issue_create: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  linear_issue_update: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  // Connectors 0.19.0: the issue edits, and the review body (its inline comments' bodies too).
  github_issue_update: { key: OPTIONAL("body"), formats: always("forge-markdown") },
  gitlab_issue_update: { key: OPTIONAL("description"), formats: always("forge-markdown") },
  github_pr_review_create: { key: REQUIRED("body"), formats: always("forge-markdown") },
  semgrep_finding_triage: { key: OPTIONAL("note"), formats: always("forge-markdown") },
  sonarqube_issue_transition: { key: OPTIONAL("comment"), formats: always("forge-markdown") },
  sonarqube_hotspot_review: { key: OPTIONAL("comment"), formats: always("forge-markdown") },
  gitguardian_incident_set_status: { key: OPTIONAL("note"), formats: always("forge-markdown") },
};

/** The rows the remote-content rule scans (read-only, for its completeness tripwire). */
export function remoteContentScannedRows(): readonly string[] {
  return Object.keys(REMOTE_CONTENT_SCANNED);
}

/** The input key the remote-content rule scans for `toolId` (read-only, for its tripwire). */
export function remoteContentScannedKeys(toolId: string): readonly string[] {
  const scan = ownLookup(REMOTE_CONTENT_SCANNED, toolId);
  return scan === undefined ? [] : [scan.key.key];
}

/**
 * The remote-content check for one row: {@link REMOTE_CONTENT_REFUSAL} or `undefined`. A required
 * key absent or not a string is refused; an optional key absent, `undefined` or `null` is skipped
 * (`null` is then refused by the null-field check) and `""` is skipped (an empty file). Any throw
 * (a hostile getter, a detector bug) refuses.
 */
export function remoteContentRefusal(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const scan = ownLookup(REMOTE_CONTENT_SCANNED, toolId);
  if (scan === undefined) return undefined;
  try {
    const formats = scan.formats(input);
    if (formats.length === 0) return undefined;
    const hit = (text: string): boolean =>
      !(text === "" && !scan.key.required) &&
      formats.some((format) => remoteContentIn(format, text));
    const refused = refusesKeys(input, [scan.key], hit) || nestedTextRefuses(toolId, input, hit);
    return refused ? REMOTE_CONTENT_REFUSAL : undefined;
  } catch {
    return REMOTE_CONTENT_REFUSAL;
  }
}
