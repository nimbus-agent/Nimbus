// The scans of model-written text for something a platform would act on: a broadcast mention, a GitLab quick
// action, a GitLab scoped label. `../model-write-refusals.ts` runs them in its own order and holds their fixed
// texts. `remote-content-refusals.ts` imports the scanned-key helpers from here, never the other way round.
//
// Mentions in page bodies (B3, plan R6): NOT scanned, so `BROADCAST_SCANNED` names no Notion or
// Confluence row. Neither API has a whole-channel mention form as these connectors call them:
// Notion rich-text mentions name one user, page, database, date, link preview or template
// (https://developers.notion.com/reference/rich-text, the mention object; a `people` property
// names users), and a Confluence storage mention is `<ac:link><ri:user .../></ac:link>`, one user
// each (https://confluence.atlassian.com/doc/confluence-storage-format-790796544.html). Each named
// user is notified and is visible verbatim in the preview. Plain `@all` / `@here` text in a page is
// inert. Also stated: a Confluence create or update notifies the page's and space's watchers as
// any edit does (the connector sends no `minorEdit`), and Notion notifies a page's followers.

import { ownValue } from "../../../util/json-object.ts";
import { nestedTextRefuses } from "../nested-text-refusals.ts";
import { tagStrippedForms } from "../tag-strip.ts";
import { settle } from "../text-normalise.ts";

// ---------------------------------------------------------------------------------------------
// OR1: broadcast mentions. A post or comment whose text would notify a whole channel, group or
// team is refused. Matching runs on a NORMALISED copy (never on what is sent or shown):
//
//  1. In a loop until the text is stable (at most NORMALISE_MAX_ROUNDS rounds; still changing
//     after that is refused, fail closed): Unicode NFKC (fullwidth `@ ! < &` fold to ASCII), then
//     every FORMAT_INVISIBLE_RANGES character and C0/C1 control removed, then ONE pass of HTML
//     entity decoding (`&lt; &gt; &amp; &quot; &apos; &nbsp;`, decimal `&#NN;`, hex `&#xNN;`, the
//     `;` optional). The order is per round, and the loop repeats it, so an entity spelled with a
//     fullwidth ampersand or with an invisible character inside it still decodes.
//  2. Whitespace runs collapse to one space; the text is lower-cased.
//
// Removing an invisible character can JOIN two words (`@all` + U+200B + `x` reads `@allx`), which
// would hide a mention a platform ends at that character, so the whole pass runs twice: once with
// those characters deleted and once with each replaced by a space. Either form matching refuses.
// TAB, LF, CR, VT and FF are whitespace in both forms. An `html` body is matched a third time with
// its tags removed. Decoding, folding and the extra forms can only ADD matches (fail closed).
//
// Scanned per row (a non-string value in the scanned field is refused):
//  - Slack `text`: any `<!` special token except `<!date^...>` (`<!channel>`, `<!here>`,
//    `<!everyone>`, `<!subteam^ID>` and their `|label` forms), and the plain words `@channel`,
//    `@here`, `@everyone` (the connector sends no `link_names`, so plain words should not notify;
//    refusing them costs nothing and does not depend on a Slack default). Allowed: `<@U123>`,
//    `<#C123>`, `@alice`.
//  - GitHub: a team, `@org/team`, in a comment `body` and (B2) an issue create's `title` and
//    optional `body`. Bound: a bare `@name` is a user or an organisation and is not caught (an
//    organisation mention notifies no members); a team can only be named in the slash form.
//  - GitLab: `@all`, and any slash path `@group/sub[/...]` (a subgroup or project, never a user),
//    in a note `body` and (B2) an issue create's `title` and optional `description`. Bound:
//    `@<top-level-group>` notifies every member but cannot be told from `@<username>` without a
//    lookup (they share one namespace), so it is NOT caught.
//  - Titles are scanned although a platform may not notify from a title (fail closed; a refused
//    model can rephrase). A required key absent or non-string is refused; an OPTIONAL key absent,
//    `undefined` or `null` is skipped, and present but non-string is refused.
//  - Teams `body`: any `<at` tag (`<at>`, `<at id=...>`, `<at/>`), plus the plain words
//    `@channel`, `@team`, `@everyone`. The 0.4.0 tool takes no `mentions` array, and Graph
//    notifies only for an `<at id>` that has a `mentions` entry, so no Teams broadcast is
//    reachable through it today; this is defence in depth. Bound: a connector version that adds a
//    `mentions` input changes the schema the template is checked against, and this rule must be
//    revisited then.
//  - Code spans are scanned too (fail closed): GitHub and GitLab do not notify inside backticks,
//    but telling code apart needs a markdown parser, and a refused model can rephrase.
// Not scanned: Discord (the connector sends `allowed_mentions: { parse: ["users"] }`, pinned by
// `discord-mentions.sync.test.ts`), Jira (plain text in one ADF text node: no mention node can
// exist; B2's issue create and update send their description the same way), Linear (comments and,
// B2, issue create/update: user mentions only), Notion and Confluence (no broadcast mention form
// in their comment APIs as this connector calls them), and every label, assignee, state and
// transition field (no free text a platform parses for mentions).
//
// Notification bounds of the B2 issue writes (stated, not refused): an assignee add notifies each
// named user, at most 10 per GitHub call and 20 per GitLab call (usernames, or on create user
// ids), one on Linear; GitHub and GitLab accept only users as assignees, so a group or team cannot
// be assigned; each is named in the preview. A GitLab label can have subscribers, who are notified
// when it is applied; who subscribes cannot be known without a lookup, so it is not refused, and
// the preview names each label. GitHub has no label subscription; a GitHub label that does not
// exist is created in the repository (the preview's field label says so).
// ---------------------------------------------------------------------------------------------

export type BroadcastService = "slack" | "teams" | "github" | "gitlab";

// The normalisation (`settle`, `foldAndStrip`, the entity decoder, NORMALISE_MAX_ROUNDS) lives in
// `text-normalise.ts` since B3r; it is unchanged.

// A plain-word mention ends where the name does: a name may contain `.` but never ends in one
// (GitLab's own reference pattern), so `@all.` at the end of a sentence still means `@all`, while
// `@all.x`, `@allison` and `a@here.com` name something else. Hence `(?!\.*[a-z0-9_-])`, not a
// lookahead that stops at the first `.`.
const SLACK_SPECIAL = /<!(?!date\^)/;
const SLACK_WORDS = /@(?:channel|here|everyone)(?!\.*[a-z0-9_-])/;
const GITHUB_TEAM = /@[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+/;
const GITLAB_ALL = /@all(?!\.*[a-z0-9_-])/;
const GITLAB_PATH = /@[a-z0-9_][a-z0-9_.-]*\/[a-z0-9_.-]+/;
const TEAMS_AT_TAG = /<at[\s>/]/;
const TEAMS_WORDS = /@(?:channel|team|everyone)(?!\.*[a-z0-9_-])/;

const BROADCAST_RULES: Readonly<Record<BroadcastService, readonly RegExp[]>> = {
  slack: [SLACK_SPECIAL, SLACK_WORDS],
  github: [GITHUB_TEAM],
  gitlab: [GITLAB_ALL, GITLAB_PATH],
  teams: [TEAMS_AT_TAG, TEAMS_WORDS],
};

/**
 * OR1: whether `text`, posted to `service`, carries a broadcast mention (see the table above).
 * Pure; `true` also when the text does not settle within `NORMALISE_MAX_ROUNDS` rounds
 * (`text-normalise.ts`).
 */
export function broadcastMentionIn(
  service: BroadcastService,
  text: string,
  opts: { readonly html: boolean },
): boolean {
  // The text as sent, too: NFKC can turn a name-ending character (a fullwidth letter) into a
  // name character, so `@all` + U+FF58 folds to `@allx` while a parser may still read `@all`.
  const forms: string[] = [text.toLowerCase()];
  for (const invisible of ["", " "]) {
    const settled = settle(text, invisible);
    if (settled === undefined) return true;
    forms.push(settled);
    if (opts.html) forms.push(...tagStrippedForms(settled));
  }
  const rules = BROADCAST_RULES[service];
  return forms.some((f) => rules.some((re) => re.test(f)));
}

/** One scanned input key; `required: false` skips it when absent, `undefined` or `null`. */
export interface ScannedKey {
  readonly key: string;
  readonly required: boolean;
}

export const REQUIRED = (key: string): ScannedKey => ({ key, required: true });
export const OPTIONAL = (key: string): ScannedKey => ({ key, required: false });

/**
 * Whether any of `keys` must be refused: a string value `refuses` matches, a required key that is
 * missing or not a string, or an optional key present with a non-string value.
 */
export function refusesKeys(
  input: Readonly<Record<string, unknown>>,
  keys: readonly ScannedKey[],
  refuses: (text: string) => boolean,
): boolean {
  return keys.some((k) => {
    const v = Object.hasOwn(input, k.key) ? input[k.key] : undefined;
    if (typeof v === "string") return refuses(v);
    return k.required || (v !== undefined && v !== null);
  });
}

interface BroadcastScan {
  readonly service: BroadcastService;
  /** The input keys holding the message, comment or issue text. */
  readonly keys: readonly ScannedKey[];
  /** Whether the input marks the text as HTML. */
  readonly htmlWhen?: (input: Readonly<Record<string, unknown>>) => boolean;
}

/**
 * B3w W4: whether a body is HTML, read from the row's own `contentType`: `true` unless it is
 * absent or exactly `"text"` (fail closed: `"HTML"`, `null`, `42` or `""` all count as HTML).
 * Used by the broadcast scan's Teams rows (which then also match the tag-stripped forms) and by
 * the remote-content formats of the Outlook draft and send and both Teams posts.
 */
export function htmlUnlessText(input: Readonly<Record<string, unknown>>): boolean {
  const contentType = Object.hasOwn(input, "contentType") ? input["contentType"] : undefined;
  return contentType !== undefined && contentType !== "text";
}

/**
 * The rows whose text the broadcast rule scans, and which fields: the messaging posts, the issue,
 * pull request and merge request comments and creates (titles included) and, since C2, the pull
 * request and merge request updates.
 */
const BROADCAST_SCANNED: Readonly<Record<string, BroadcastScan>> = {
  slack_message_post: { service: "slack", keys: [REQUIRED("text")] },
  slack_message_post_dm: { service: "slack", keys: [REQUIRED("text")] },
  teams_message_post: { service: "teams", keys: [REQUIRED("body")], htmlWhen: htmlUnlessText },
  teams_message_post_chat: { service: "teams", keys: [REQUIRED("body")], htmlWhen: htmlUnlessText },
  github_issue_comment_create: { service: "github", keys: [REQUIRED("body")] },
  gitlab_issue_note_create: { service: "gitlab", keys: [REQUIRED("body")] },
  gitlab_mr_note_create: { service: "gitlab", keys: [REQUIRED("body")] },
  // B2: the issue creates (title always, the body or description when set).
  github_issue_create: { service: "github", keys: [REQUIRED("title"), OPTIONAL("body")] },
  gitlab_issue_create: { service: "gitlab", keys: [REQUIRED("title"), OPTIONAL("description")] },
  // C2: the pull request and merge request creates (title required) and updates (every key
  // optional: an update may leave the title or the text alone). Branch names and refs are not
  // scanned: a ref cannot notify.
  github_pr_create: { service: "github", keys: [REQUIRED("title"), OPTIONAL("body")] },
  github_pr_update: { service: "github", keys: [OPTIONAL("title"), OPTIONAL("body")] },
  gitlab_mr_create: { service: "gitlab", keys: [REQUIRED("title"), OPTIONAL("description")] },
  gitlab_mr_update: { service: "gitlab", keys: [OPTIONAL("title"), OPTIONAL("description")] },
  // Connectors 0.19.0: the issue edits, and the review body plus each inline comment's body
  // (`comments[].body`, through `nested-text-refusals.ts`).
  github_issue_update: { service: "github", keys: [OPTIONAL("title"), OPTIONAL("body")] },
  gitlab_issue_update: { service: "gitlab", keys: [OPTIONAL("title"), OPTIONAL("description")] },
  github_pr_review_create: { service: "github", keys: [REQUIRED("body")] },
};

/**
 * The input keys the broadcast rule scans for `toolId` (empty for a row it does not scan).
 * Read-only; the completeness tripwire reads it so a new GitHub or GitLab text field cannot be
 * offered unscanned.
 */
export function scannedTextKeys(toolId: string): readonly string[] {
  return ownValue(BROADCAST_SCANNED, toolId)?.keys.map((k) => k.key) ?? [];
}

/** OR1 for one row: a scanned field carries a broadcast mention (a non-string one is refused). */
export function refusesBroadcast(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
): boolean {
  const scan = ownValue(BROADCAST_SCANNED, toolId);
  if (scan === undefined) return false;
  const html = scan.htmlWhen?.(input) ?? false;
  const hit = (text: string): boolean => broadcastMentionIn(scan.service, text, { html });
  return refusesKeys(input, scan.keys, hit) || nestedTextRefuses(toolId, input, hit);
}

// ---------------------------------------------------------------------------------------------
// GitLab quick actions (coordinator ruling 2026-11-05, recorded for the owner): GitLab runs
// `/close`, `/merge`, `/approve`, `/assign @x` and the rest from a note body and from an issue's
// description at create, so model-written GitLab text could change the issue or merge request's
// state. Scanned (ruling R-QA, 2026-11-05): a note `body`, an issue create's `description` and (C2) a
// merge request create's or update's `description`, the fields GitLab parses for quick actions; NOT the title, which GitLab does not parse (a title such
// as `/api is down` is allowed). A scanned field is refused when any line of it, normalised as for
// broadcast mentions but keeping its line breaks (both the deleted and the spaced form), begins
// with optional whitespace, then `/`, then a letter. A fenced code block does NOT exempt it (fail
// closed). `and/or` or a URL mid-line is not a quick action.
// ---------------------------------------------------------------------------------------------

const QUICK_ACTION_LINE = /^\s*\/[a-z]/;

/** Whether a GitLab note body carries a quick-action line (or does not settle: refused). */
export function gitlabQuickActionIn(text: string): boolean {
  for (const invisible of ["", " "]) {
    const settled = settle(text, invisible, true);
    if (settled === undefined) return true;
    if (settled.split("\n").some((line) => QUICK_ACTION_LINE.test(line))) return true;
  }
  return false;
}

/** The GitLab rows whose text GitLab parses for quick actions, and which fields. */
const GITLAB_QUICK_ACTION_ROWS: Readonly<Record<string, readonly ScannedKey[]>> = {
  gitlab_issue_note_create: [REQUIRED("body")],
  gitlab_mr_note_create: [REQUIRED("body")],
  gitlab_issue_create: [OPTIONAL("description")],
  // C2: GitLab parses a merge request description for quick actions at create and at edit.
  gitlab_mr_create: [OPTIONAL("description")],
  gitlab_mr_update: [OPTIONAL("description")],
  // Connectors 0.19.0: an issue edit's description (the connector refuses the same lines itself).
  gitlab_issue_update: [OPTIONAL("description")],
};

/** The input keys the quick-action rule scans for `toolId` (read-only, for its tripwire). */
export function quickActionTextKeys(toolId: string): readonly string[] {
  return ownValue(GITLAB_QUICK_ACTION_ROWS, toolId)?.map((k) => k.key) ?? [];
}

/** GitLab text that runs a quick action (a non-string scanned value is refused). */
export function refusesGitlabQuickAction(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
): boolean {
  const keys = ownValue(GITLAB_QUICK_ACTION_ROWS, toolId);
  if (keys === undefined) return false;
  return refusesKeys(input, keys, gitlabQuickActionIn);
}

// ---------------------------------------------------------------------------------------------
// GitLab scoped labels (owner ruling OR-B2-2): applying `key::value` REMOVES the issue's existing
// label with the same key, so "add" would not be add-only. A label is refused when its text,
// normalised as for broadcast mentions (NFKC folds the fullwidth colon U+FF1A to `:`; both the
// deleted and the spaced invisible forms), contains `::`. Checked on `gitlab_issue_labels_add` and
// `gitlab_issue_create` `labels`; a present value that is not an array of strings is refused, an
// unset optional one skipped. Both doors (it runs inside `messagingDestinationRefusal`).
// ---------------------------------------------------------------------------------------------

/** Whether one GitLab label is (or normalises to) a scoped label, or does not settle. */
export function gitlabScopedLabelIn(label: string): boolean {
  if (label.includes("::")) return true;
  for (const invisible of ["", " "]) {
    const settled = settle(label, invisible);
    if (settled === undefined || settled.includes("::")) return true;
  }
  return false;
}

/** The GitLab rows whose `labels` the scoped-label rule checks. */
const GITLAB_LABEL_ROWS: Readonly<Record<string, ScannedKey>> = {
  gitlab_issue_labels_add: REQUIRED("labels"),
  gitlab_issue_create: OPTIONAL("labels"),
};

/** The input key the scoped-label rule checks for `toolId` (read-only, for its tripwire). */
export function scopedLabelKeys(toolId: string): readonly string[] {
  const k = ownValue(GITLAB_LABEL_ROWS, toolId);
  return k === undefined ? [] : [k.key];
}

/** A GitLab label list carrying a scoped label, or one that is not an array of strings. */
export function refusesGitlabScopedLabel(
  toolId: string,
  input: Readonly<Record<string, unknown>>,
): boolean {
  const k = ownValue(GITLAB_LABEL_ROWS, toolId);
  if (k === undefined) return false;
  const v = Object.hasOwn(input, k.key) ? input[k.key] : undefined;
  if (!k.required && (v === undefined || v === null)) return false;
  if (!Array.isArray(v)) return true;
  return (v as unknown[]).some((l) => typeof l !== "string" || gitlabScopedLabelIn(l));
}
