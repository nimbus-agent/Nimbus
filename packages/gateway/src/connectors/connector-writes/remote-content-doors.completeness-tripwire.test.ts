import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import {
  installedConnectorsPackageRoot,
  readConnectorPackageSources,
  scanWriteToolRegistrations,
} from "../testing/connector-write-registrations.ts";
import { installedConnectorSource } from "../testing/installed-connector-source.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { isModelOfferableRow } from "./model-offerable.ts";
import { remoteContentScannedKeys, remoteContentScannedRows } from "./model-write-refusals.ts";
import { SECURITY_ROWS } from "./security.ts";

// ---------------------------------------------------------------------------------------------
// Completeness tripwire (plan Task 5): a new body-carrying row cannot be offered or proposed
// without being scanned or named here with its reason.
// ---------------------------------------------------------------------------------------------

/** Offerable or proposable rows with a body/text/description/content field that are NOT scanned. */
const NOT_SCANNED_REMOTE: Readonly<Record<string, string>> = {
  slack_message_post:
    "connector sends `text` only, no blocks; mrkdwn has no inline image (pinned (j))",
  slack_message_post_dm:
    "connector sends `text` only, no blocks; mrkdwn has no inline image (pinned (j))",
  discord_message_post:
    "`content` only, no embeds (pinned (j)); an auto-embed is Discord's own fetch",
  jira_issue_create: "one plain ADF text node, pinned (j)",
  jira_issue_update: "one plain ADF text node, pinned (j)",
  jira_comment_add: "one plain ADF text node, pinned (j)",
  notion_comment_create: "plain rich text",
  gmail_draft_create: "sent as text/plain",
  apple_mail_draft_create: "sent as text/plain",
  outlook_calendar_create: "the connector always sends contentType Text (B4 R4)",
  apple_calendar_event_create: "iCalendar DESCRIPTION text (B4 R4)",
  gcal_event_create: "owner ruling 0.20.0, as Outlook's; Google may render HTML here (a bound)",
  gcal_event_update: "owner ruling 0.20.0, as Outlook's; Google may render HTML here (a bound)",
  gcal_event_delete: "no text field; the schema reader over-reads the sibling schema consts",
  github_file_commit:
    "bound row (I54): the commit message and file text are shown in full as a diff and deliberately not scanned (commit-free-text.test.ts)",
  gitlab_commit_create:
    "bound row (I54): the commit message and file text are shown in full as a diff and deliberately not scanned (commit-free-text.test.ts)",
  github_branch_create:
    "no text field: branch and fromRef are refs, which cannot load content (C2)",
  gitlab_branch_create:
    "no text field: branch and fromRef are refs (C2); the schema reader over-reads a `description` from the unrelated schema after `gitlabRefSchema`",
};

/**
 * The string schema constants a key may name (`body: noteBodySchema`, `const noteBodySchema =
 * z.string()...`), and those made from one (`const commentSchema = descriptionSchema.refine(...)`).
 */
function stringSchemasOf(file: string): ReadonlySet<string> {
  const inline = file.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*z\s*\.\s*string\b/g);
  const names = new Set([...inline].map((m) => m[1] ?? ""));
  for (const m of file.matchAll(/\bconst\s+([\w$]+)\s*=\s*([\w$]+)\.refine\(/g)) {
    if (names.has(m[2] ?? "")) names.add(m[1] ?? "");
  }
  return names;
}

/** The free-text keys of a tool's installed 0.5.0 zod schema, found by registration. */
function schemaTextKeys(toolId: string): readonly string[] {
  const out = new Set<string>();
  for (const r of SCAN.registrations.filter((x) => x.id === toolId)) {
    const own = stripComments(SOURCES.find((src) => src.rel === r.file)?.text ?? "");
    let text = own.slice(r.span[0], r.span[1] + 1);
    // The registering file first, then the rest of its connector: a schema may live in either.
    const file = `${own}\n${stripComments(installedConnectorSource(r.file.split("/")[1] ?? ""))}`;
    // The schema named in the call (`const <name> = z.object(...)` or `= base.extend(...)`) in the
    // same connector, followed through `.extend` bases (`outlookDraftCreateArgs = outlookMailSendArgs.extend`).
    const seen = new Set<string>();
    let pending = text;
    while (pending !== "") {
      let found = "";
      for (const m of pending.matchAll(/\b([A-Za-z_$][\w$]*)\b/g)) {
        const name = m[1] ?? "";
        if (seen.has(name)) continue;
        seen.add(name);
        const head = `const ${name} = `;
        const at = file.indexOf(head);
        if (at === -1) continue;
        // Only a schema definition: `= z.` or `= <base>.extend(`, never a helper function.
        const rhs = file.slice(at + head.length, at + head.length + 200);
        if (/^(?:z\s*\.|[A-Za-z_$][\w$]*\s*\.\s*extend\s*\()/.test(rhs))
          found += file.slice(at, file.indexOf("});", at) + 3);
      }
      text += found;
      pending = found;
    }
    const stringSchemas = stringSchemasOf(file);
    for (const m of text.matchAll(
      /\b(body|text|description|content|message)\s*:\s*(z\s*\.\s*string\b|[A-Za-z_$][\w$]*)/g,
    )) {
      const value = m[2] ?? "";
      if (/^z\s*\./.test(value) || stringSchemas.has(value)) out.add(m[1] ?? "");
    }
  }
  return [...out];
}

const SOURCES = readConnectorPackageSources(installedConnectorsPackageRoot());
const SCAN = scanWriteToolRegistrations(SOURCES);

const BODY_KEYS = new Set(["body", "text", "description", "content"]);
const MARKUP_KEYS = new Set(["storageHtml", "childrenJson", "propertiesJson"]);
const TRIAGE = new Set(SECURITY_ROWS.flatMap((r) => [`${r.toolId}.note`, `${r.toolId}.comment`]));

describe("B3r and B3w completeness tripwire", () => {
  // An outside agent reaches every row the model is offered, so one set covers both.
  const doorRows = CONNECTOR_WRITE_ROWS.filter((r) => isModelOfferableRow(r));

  test("the scanned rows are exactly the thirty-six, with exactly the field column", () => {
    const fields = Object.fromEntries(
      remoteContentScannedRows().map((id) => [id, remoteContentScannedKeys(id)]),
    );
    // `toEqual` on the object compares its key set too: it pins the row list as well as the fields.
    expect(remoteContentScannedRows()).toHaveLength(36);
    expect(fields).toEqual({
      outlook_draft_create: ["body"],
      confluence_page_create: ["storageHtml"],
      confluence_page_update: ["storageHtml"],
      confluence_page_append: ["storageHtml"],
      confluence_comment_add: ["storageHtml"],
      notion_block_append: ["childrenJson"],
      notion_page_update: ["propertiesJson"],
      obsidian_append_to_daily_note: ["content"],
      gdrive_file_create: ["content"],
      outlook_mail_send: ["body"],
      teams_message_post: ["body"],
      teams_message_post_chat: ["body"],
      github_issue_comment_create: ["body"],
      bitbucket_pr_comment_create: ["body"],
      github_issue_create: ["body"],
      github_pr_create: ["body"],
      github_pr_update: ["body"],
      // 0.19.0; the review's `comments[].body` too (nestedTextKeys, `github-pr-review-rows.test.ts`).
      github_issue_update: ["body"],
      github_pr_review_create: ["body"],
      gitlab_issue_update: ["description"],
      gitlab_mr_create: ["description"],
      gitlab_mr_update: ["description"],
      gitlab_issue_note_create: ["body"],
      gitlab_mr_note_create: ["body"],
      gitlab_issue_create: ["description"],
      linear_comment_create: ["body"],
      linear_issue_create: ["description"],
      linear_issue_update: ["description"],
      monday_comment_add: ["body"],
      azure_devops_ticket_comment_add: ["body"],
      azure_devops_ticket_create: ["description"],
      azure_devops_ticket_update: ["description"],
      // 0.25.0: the security triage note or comment (optional; each scanner renders Markdown).
      semgrep_finding_triage: ["note"],
      sonarqube_issue_transition: ["comment"],
      sonarqube_hotspot_review: ["comment"],
      gitguardian_incident_set_status: ["note"],
    });
    expect(remoteContentScannedKeys("gmail_draft_create")).toEqual([]);
  });

  test("every row with a markup field (by key or by an HTML / block JSON label) is scanned", () => {
    for (const r of doorRows) {
      for (const f of r.preview?.fields ?? []) {
        const markup = MARKUP_KEYS.has(f.key) || /HTML|block JSON/.test(f.label);
        if (markup)
          expect(remoteContentScannedKeys(r.toolId), `${r.toolId}.${f.key}`).toContain(f.key);
      }
    }
  });

  test("outlook_draft_create's template carries contentType (the format rule reads it)", () => {
    const r = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === "outlook_draft_create");
    expect(r?.preview?.fields.map((f) => f.key)).toContain("contentType");
  });

  test("every other body-carrying door row is named, with its reason", () => {
    const unexplained: string[] = [];
    for (const r of doorRows) {
      if (r.preview === undefined) {
        // An untemplated row on a door must be scanned (the mail sends, which had no template,
        // are never offered to an agent or the model since AD3b).
        if (remoteContentScannedKeys(r.toolId).length === 0) {
          unexplained.push(`${r.toolId} (untemplated)`);
        }
        continue;
      }
      const hasBody = r.preview.fields.some((f) => BODY_KEYS.has(f.key) || MARKUP_KEYS.has(f.key));
      if (!hasBody) continue;
      const scanned = remoteContentScannedKeys(r.toolId).length > 0;
      if (!scanned && !Object.hasOwn(NOT_SCANNED_REMOTE, r.toolId)) unexplained.push(r.toolId);
      if (scanned && Object.hasOwn(NOT_SCANNED_REMOTE, r.toolId))
        unexplained.push(`${r.toolId} (both)`);
    }
    expect(unexplained).toEqual([]);
    // No stale entries: each named row still exists on a door.
    const ids = new Set(doorRows.map((r) => r.toolId));
    for (const id of Object.keys(NOT_SCANNED_REMOTE)) {
      expect(ids.has(id), id).toBe(true);
    }
  });

  /** Final B3w review, item 4: per KEY. Each free-text key an offerable tool's schema declares is
   *  scanned for that tool, unless the whole tool is named as not scanned. */
  function unclassifiedKeys(toolId: string, keys: readonly string[]): readonly string[] {
    if (Object.hasOwn(NOT_SCANNED_REMOTE, toolId)) return [];
    const scanned = remoteContentScannedKeys(toolId);
    return keys.filter((k) => !scanned.includes(k)).map((k) => `${toolId}.${k}`);
  }

  test("the per-key check names a key a scanned tool does not scan (a synthetic extra key)", () => {
    expect(unclassifiedKeys("github_issue_comment_create", ["body"])).toEqual([]);
    expect(unclassifiedKeys("github_issue_comment_create", ["body", "message"])).toEqual([
      "github_issue_comment_create.message",
    ]);
    expect(unclassifiedKeys("slack_message_post", ["text", "message"])).toEqual([]);
  });

  test("every free-text key of every offerable tool's 0.5.0 schema is scanned or its tool named", () => {
    const unexplained: string[] = [];
    let withKeys = 0;
    for (const toolId of new Set(doorRows.map((r) => r.toolId))) {
      const keys = schemaTextKeys(toolId);
      if (keys.length === 0) continue;
      withKeys++;
      unexplained.push(...unclassifiedKeys(toolId, keys));
    }
    expect(unexplained).toEqual([]);
    // The reader sees real schemas (a broken reader would see none and pass vacuously).
    expect(withKeys).toBeGreaterThan(15);
    expect(schemaTextKeys("outlook_mail_send")).toContain("body");
    // Not vacuous per key either: the reader finds every scanned plain-text key but the markup keys
    // and, on the four triage rows only, `note` / `comment` (checked in security.test.ts).
    const outside = (id: string, k: string) => MARKUP_KEYS.has(k) || TRIAGE.has(`${id}.${k}`);
    for (const id of remoteContentScannedRows()) {
      const plain = remoteContentScannedKeys(id).filter((k) => !outside(id, k));
      expect(schemaTextKeys(id), id).toEqual(plain);
    }
  });
});
