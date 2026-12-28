import { describe, expect, test } from "bun:test";
import { serviceOf } from "../../engine/service-of.ts";
import { isReadOnlyToolId } from "../../share/read-tool-registry.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { beforeReaderProblems } from "./before-reader.ts";
import { BEFORE_EXCERPT_MAX_CHARS, codePointLength } from "./before-select.ts";
import { DRIVE_FOLDER_MIME, selectDriveParentFolder } from "./files.ts";
import { renderConnectorWritePreviewLines } from "./preview.ts";
import {
  ESC,
  HOSTILE,
  JIRA,
  mcp,
  previewFor,
  RLO,
  realRow,
  runReal,
  without,
} from "./testing/before-reader.test-helpers.ts";

interface ReaderCase {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly args: Record<string, unknown>;
  /** A realistic reply body, shaped from the 0.4.0 tool's request. */
  readonly reply: Record<string, unknown>;
  readonly fields: ReadonlyArray<{ label: string; value: string }>;
  /** `reply` without the identity field, and (`withIdentity`) with it set to `v`. */
  readonly withoutIdentity: Record<string, unknown>;
  readonly withIdentity: (v: string) => Record<string, unknown>;
}

const GH_ISSUE = {
  title: "Login fails",
  state: "open",
  body: "BODY-MUST-NOT-SHOW",
  user: { login: "x" },
};
const GL_MR = {
  title: "Add cache",
  state: "opened",
  source_branch: "feat/cache",
  target_branch: "main",
  description: "DESCRIPTION-MUST-NOT-SHOW",
};
const LINEAR = {
  issue: {
    id: "8f2b0a1c-0000-4000-8000-000000000001",
    identifier: "ENG-12",
    title: "Flaky test",
    description: "DESCRIPTION-MUST-NOT-SHOW",
    state: { id: "s", name: "Todo", type: "unstarted" },
  },
};
const notionPage = (title: unknown) => ({
  page: {
    object: "page",
    properties: {
      Tags: { id: "t", type: "multi_select", multi_select: [] },
      Name: { id: "title", type: "title", title },
    },
  },
  blockChildren: {
    results: [{ paragraph: { rich_text: [{ plain_text: "BLOCK-MUST-NOT-SHOW" }] } }],
  },
});
const CONFLUENCE = {
  id: "123",
  title: "Runbook",
  space: { key: "ENG" },
  version: { number: 4 },
  body: { storage: { value: "<p>STORAGE-MUST-NOT-SHOW</p>" } },
};

const OBSIDIAN_NOTE = {
  vault_id: "0123456789ab",
  vault_name: "Work",
  path: "Daily/2026-11-05.md",
  exists: true,
  size_bytes: 12,
  tail: "- [ ] ship\n",
};

const READERS: Readonly<Record<string, ReaderCase>> = {
  obsidian_append_to_daily_note: {
    tool: "obsidian_daily_note_get",
    input: { vault_id: "Work", date_iso: "2026-11-05", content: "new" },
    args: { vault_id: "Work", date_iso: "2026-11-05" },
    reply: OBSIDIAN_NOTE,
    fields: [
      { label: "Vault", value: "Work" },
      { label: "Daily note", value: "Daily/2026-11-05.md" },
      { label: "Exists", value: "yes" },
      { label: "Current length", value: "12 bytes (kept)" },
      { label: "Current end", value: "- [ ] ship\n" },
    ],
    withoutIdentity: without(OBSIDIAN_NOTE, "vault_name"),
    withIdentity: (v) => ({ ...OBSIDIAN_NOTE, vault_name: v }),
  },
  github_issue_comment_create: {
    tool: "github_issue_get",
    input: { owner: "o", repo: "r", issueNumber: 42, body: "new" },
    args: { owner: "o", repo: "r", issueNumber: 42 },
    reply: GH_ISSUE,
    fields: [
      { label: "Title", value: "Login fails" },
      { label: "State", value: "open" },
      { label: "Kind", value: "issue" },
    ],
    withoutIdentity: without(GH_ISSUE, "title"),
    withIdentity: (v) => ({ ...GH_ISSUE, title: v }),
  },
  gitlab_issue_note_create: {
    tool: "gitlab_issue_get",
    input: { projectPath: "g/r", issueIid: 7, body: "new" },
    args: { projectPath: "g/r", issueIid: 7 },
    reply: { title: "Broken", state: "opened", description: "DESCRIPTION-MUST-NOT-SHOW" },
    fields: [
      { label: "Title", value: "Broken" },
      { label: "State", value: "opened" },
    ],
    withoutIdentity: { state: "opened" },
    withIdentity: (v) => ({ title: v, state: "opened" }),
  },
  gitlab_mr_note_create: {
    tool: "gitlab_mr_get",
    input: { projectPath: "g/r", mergeRequestIid: 9, body: "new" },
    args: { projectPath: "g/r", mergeRequestIid: 9 },
    reply: GL_MR,
    fields: [
      { label: "Title", value: "Add cache" },
      { label: "State", value: "opened" },
      { label: "Branches", value: "feat/cache -> main" },
    ],
    withoutIdentity: without(GL_MR, "title"),
    withIdentity: (v) => ({ ...GL_MR, title: v }),
  },
  jira_comment_add: {
    tool: "jira_issue_get",
    input: { issueKey: "NIM-1", body: "new" },
    args: { issueKey: "NIM-1" },
    reply: JIRA,
    fields: [
      { label: "Summary", value: "Fix login" },
      { label: "Status", value: "In Progress" },
      { label: "Type", value: "Bug" },
    ],
    withoutIdentity: { ...JIRA, fields: without(JIRA.fields, "summary") },
    withIdentity: (v) => ({ ...JIRA, fields: { ...JIRA.fields, summary: v } }),
  },
  linear_comment_create: {
    tool: "linear_issue_get",
    input: { issueId: "8f2b0a1c-0000-4000-8000-000000000001", body: "new" },
    args: { issueId: "8f2b0a1c-0000-4000-8000-000000000001" },
    reply: LINEAR,
    fields: [
      { label: "Issue", value: "ENG-12" },
      { label: "Title", value: "Flaky test" },
      { label: "State", value: "Todo" },
    ],
    withoutIdentity: { issue: without(LINEAR.issue, "title") },
    withIdentity: (v) => ({ issue: { ...LINEAR.issue, title: v } }),
  },
  notion_comment_create: {
    tool: "notion_page_get",
    input: { pageId: "1a2b", text: "new" },
    args: { pageId: "1a2b" },
    reply: notionPage([{ plain_text: "Road" }, { plain_text: "map" }]),
    fields: [{ label: "Title", value: "Roadmap" }],
    withoutIdentity: { page: { properties: { Tags: { type: "multi_select" } } } },
    withIdentity: (v) => notionPage([{ plain_text: v }]),
  },
  confluence_comment_add: {
    tool: "confluence_page_get",
    input: { pageId: "123", storageHtml: "<p>new</p>" },
    args: { pageId: "123" },
    reply: CONFLUENCE,
    fields: [
      { label: "Title", value: "Runbook" },
      { label: "Space", value: "ENG" },
      { label: "Version", value: "4" },
    ],
    withoutIdentity: without(CONFLUENCE, "title"),
    withIdentity: (v) => ({ ...CONFLUENCE, title: v }),
  },
};

/** A B1 reader's `select` over the reply alone (one read: no pick it uses, no second reply). */
function selectOf(toolId: string): (reply: unknown) => readonly { label: string; value: string }[] {
  const before = realRow(toolId).before;
  if (before === undefined) throw new Error(`no reader on ${toolId}`);
  return (reply) => before.select(reply, Object.freeze(Object.create(null)), undefined);
}

describe("the B1 before-readers (plan R3)", () => {
  for (const [toolId, c] of Object.entries(READERS)) {
    describe(toolId, () => {
      test("reads its connector's read tool with the target keys only", async () => {
        const r = realRow(toolId);
        expect(r.before?.tool).toBe(c.tool);
        const { seen } = await runReal(toolId, c.input, mcp(c.reply));
        expect(seen).toEqual([
          {
            type: `${serviceOf(r.actionType)}.before.read`,
            payload: {
              mcpToolId: mcpClientToolKey(serviceOf(r.actionType), c.tool),
              input: c.args,
            },
          },
        ]);
      });

      test("a realistic reply gives exactly the identity fields (never a body)", async () => {
        const { out } = await runReal(toolId, c.input, mcp(c.reply));
        expect(out).toEqual({ status: "ok", fields: [...c.fields] });
        expect(JSON.stringify(out)).not.toContain("MUST-NOT-SHOW");
      });

      test("a plain-object reply works too", () => {
        expect(selectOf(toolId)(c.reply)).toEqual([...c.fields]);
      });

      test("without the identity field select throws: the prompt reads unavailable (failed)", async () => {
        expect(() => selectOf(toolId)(mcp(c.withoutIdentity))).toThrow();
        const { out } = await runReal(toolId, c.input, mcp(c.withoutIdentity));
        expect(out).toEqual({ status: "unavailable", reason: "failed" });
      });

      test("an isError result is unavailable (failed)", async () => {
        const { out } = await runReal(toolId, c.input, { ...mcp(c.reply), isError: true });
        expect(out).toEqual({ status: "unavailable", reason: "failed" });
      });

      test("a hostile identity value is sanitised: no raw RLO, ESC or line break reaches the prompt", async () => {
        const { out } = await runReal(toolId, c.input, mcp(c.withIdentity(HOSTILE)));
        if (out?.status !== "ok") throw new Error("expected ok");
        const json = JSON.stringify(out);
        expect(json).not.toContain(RLO);
        expect(json).not.toContain(ESC);
        expect(out.fields.some((f) => f.value.includes(String.raw`\u{202E}`))).toBe(true);
        expect(out.fields.some((f) => f.value.includes(String.raw`\u{001B}`))).toBe(true);
        const p = { ...previewFor(toolId, c.input), before: out };
        const lines = renderConnectorWritePreviewLines(p);
        expect(lines.some((l) => l.startsWith("Approved"))).toBe(false);
        for (const l of lines) expect(l.includes("\n"), l).toBe(false);
      });
    });
  }

  test("GitHub: a reply carrying pull_request is a pull request; a null one is an issue", () => {
    const select = selectOf("github_issue_comment_create");
    expect(select(mcp({ ...GH_ISSUE, pull_request: { url: "u" } }))).toContainEqual({
      label: "Kind",
      value: "pull request",
    });
    expect(select(mcp({ ...GH_ISSUE, pull_request: null }))).toContainEqual({
      label: "Kind",
      value: "issue",
    });
    expect(select(mcp(GH_ISSUE))).toContainEqual({ label: "Kind", value: "issue" });
  });

  test("optional fields that are absent are omitted, not blank", () => {
    const sel = (id: string, reply: unknown) => selectOf(id)(mcp(reply));
    expect(sel("github_issue_comment_create", { title: "t" })).toEqual([
      { label: "Title", value: "t" },
      { label: "Kind", value: "issue" },
    ]);
    expect(sel("gitlab_mr_note_create", { title: "t", source_branch: "a" })).toEqual([
      { label: "Title", value: "t" },
    ]);
    expect(sel("jira_comment_add", { fields: { summary: "s" } })).toEqual([
      { label: "Summary", value: "s" },
    ]);
    expect(sel("linear_comment_create", { issue: { title: "t" } })).toEqual([
      { label: "Title", value: "t" },
    ]);
    expect(sel("confluence_comment_add", { title: "t" })).toEqual([{ label: "Title", value: "t" }]);
    expect(sel("gitlab_issue_note_create", { title: "t" })).toEqual([
      { label: "Title", value: "t" },
    ]);
  });

  test("Notion: a title property whose title is not a list, or no page, throws", () => {
    const sel = selectOf("notion_comment_create");
    expect(() =>
      sel(mcp({ page: { properties: { Name: { type: "title", title: "x" } } } })),
    ).toThrow();
    expect(() => sel(mcp({ blockChildren: {} }))).toThrow();
    expect(() => sel(mcp({ page: { properties: { Name: "x" } } }))).toThrow();
    // A part without plain_text contributes nothing.
    expect(sel(mcp(notionPage([{ text: {} }, { plain_text: "A" }])))).toEqual([
      { label: "Title", value: "A" },
    ]);
  });

  test("Notion: an empty joined title throws, so the prompt reads unavailable (failed)", async () => {
    const sel = selectOf("notion_comment_create");
    for (const parts of [[], [{ plain_text: "" }], [{ text: {} }]]) {
      expect(() => sel(mcp(notionPage(parts))), JSON.stringify(parts)).toThrow();
    }
    const { out } = await runReal(
      "notion_comment_create",
      { pageId: "1a2b", text: "x" },
      mcp(notionPage([{ plain_text: "" }])),
    );
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
  });

  test("a Jira reply with a 1 MB description yields only the three fields", async () => {
    const big = { ...JIRA, fields: { ...JIRA.fields, description: "d".repeat(1024 * 1024) } };
    const { out } = await runReal(
      "jira_comment_add",
      READERS["jira_comment_add"]?.input ?? {},
      mcp(big),
    );
    expect(out).toEqual({ status: "ok", fields: [...(READERS["jira_comment_add"]?.fields ?? [])] });
  });
});

// ---- B4a: the Drive folder reader (plan R3, Review Focus 3) -----------------------------------

const DRIVE_FOLDER = {
  id: "F1",
  name: "Team notes",
  mimeType: DRIVE_FOLDER_MIME,
  trashed: false,
  shared: false,
  owners: [{ displayName: "Alice", emailAddress: "alice@example.com" }],
  description: "DESCRIPTION-MUST-NOT-SHOW",
};
const MY_DRIVE = {
  id: "0AAroot",
  name: "My Drive",
  mimeType: DRIVE_FOLDER_MIME,
  shared: false,
  owners: [{ emailAddress: "me@example.com" }],
};
const driveInput = (parentId?: unknown): Record<string, unknown> =>
  parentId === undefined
    ? { name: "notes.md", content: "# Notes" }
    : { name: "notes.md", content: "# Notes", parentId };

describe("the B4a Drive folder reader (plan R3)", () => {
  const select = (reply: unknown) => selectDriveParentFolder(reply);
  const field = (fields: readonly { label: string; value: string }[], label: string) =>
    fields.find((f) => f.label === label)?.value;

  test("its read tool is gdrive_file_metadata, a read (the metadata verb), never a write", () => {
    expect(realRow("gdrive_file_create").before?.tool).toBe("gdrive_file_metadata");
    expect(realRow("gdrive_file_create").before?.argKeys).toEqual(["parentId"]);
    expect(isReadOnlyToolId("gdrive_file_metadata")).toBe(true);
    expect(beforeReaderProblems(realRow("gdrive_file_create"))).toEqual([]);
  });

  test("parentId unset: the read is { fileId: root } and the before names My Drive", async () => {
    const { out, seen } = await runReal("gdrive_file_create", driveInput(), mcp(MY_DRIVE));
    expect(seen).toEqual([
      {
        type: "google_drive.before.read",
        payload: { mcpToolId: "google_drive_gdrive_file_metadata", input: { fileId: "root" } },
      },
    ]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "Folder", value: "My Drive" },
        { label: "Folder type", value: "folder" },
        { label: "Shared", value: "no" },
        { label: "Owner", value: "me@example.com" },
      ],
    });
  });

  test("parentId F1: the read is { fileId: F1 }; no In trash line when trashed is false", async () => {
    const { out, seen } = await runReal("gdrive_file_create", driveInput("F1"), mcp(DRIVE_FOLDER));
    expect(seen.map((a) => a.payload?.["input"])).toEqual([{ fileId: "F1" }]);
    expect(out).toEqual({
      status: "ok",
      fields: [
        { label: "Folder", value: "Team notes" },
        { label: "Folder type", value: "folder" },
        { label: "Shared", value: "no" },
        { label: "Owner", value: "alice@example.com" },
      ],
    });
    expect(JSON.stringify(out)).not.toContain("MUST-NOT-SHOW");
  });

  test("a parentId that is not a non-empty string reads nothing: unavailable (failed), never My Drive", async () => {
    for (const bad of [42, null, "", true, { id: "F1" }, ["F1"]]) {
      const { out, seen } = await runReal("gdrive_file_create", driveInput(bad), mcp(MY_DRIVE));
      expect(seen, JSON.stringify(bad)).toEqual([]);
      expect(out, JSON.stringify(bad)).toEqual({ status: "unavailable", reason: "failed" });
    }
  });

  test("a file, not a folder: Folder type says Drive will refuse the create", () => {
    expect(
      field(select(mcp({ ...DRIVE_FOLDER, mimeType: "application/pdf" })), "Folder type"),
    ).toBe("not a folder (application/pdf): Drive will refuse the create");
    expect(field(select(mcp({ name: "x" })), "Folder type")).toBe(
      "not a folder (unknown type): Drive will refuse the create",
    );
  });

  test("shared: true is the warning line; anything else is no", () => {
    expect(field(select(mcp({ ...DRIVE_FOLDER, shared: true })), "Shared")).toBe(
      "yes: the new file is visible to everyone this folder is shared with",
    );
    for (const shared of [false, "true", 1, null, undefined]) {
      expect(field(select(mcp({ ...DRIVE_FOLDER, shared })), "Shared")).toBe("no");
    }
  });

  test("owners: the first address (or name), the rest counted; none readable is omitted", () => {
    const three = [
      { emailAddress: "a@x" },
      { emailAddress: "b@x" },
      { displayName: "C", emailAddress: "c@x" },
    ];
    expect(field(select(mcp({ ...DRIVE_FOLDER, owners: three })), "Owner")).toBe("a@x and 2 more");
    expect(field(select(mcp({ ...DRIVE_FOLDER, owners: [{ displayName: "Bob" }] })), "Owner")).toBe(
      "Bob",
    );
    for (const owners of [[], [{}], "a@x", undefined]) {
      expect(field(select(mcp({ ...DRIVE_FOLDER, owners })), "Owner")).toBeUndefined();
    }
  });

  test("a trashed folder gets In trash: yes; only trashed === true does", () => {
    expect(field(select(mcp({ ...DRIVE_FOLDER, trashed: true })), "In trash")).toBe("yes");
    for (const trashed of [false, "true", undefined]) {
      expect(field(select(mcp({ ...DRIVE_FOLDER, trashed })), "In trash")).toBeUndefined();
    }
  });

  test("a reply without name, an isError reply or a 5 MB reply: unavailable (failed)", async () => {
    const noName: Record<string, unknown> = { ...DRIVE_FOLDER };
    delete noName["name"];
    const huge = mcp({ ...DRIVE_FOLDER, description: "a".repeat(5 * 1024 * 1024) });
    for (const reply of [mcp(noName), { ...mcp(DRIVE_FOLDER), isError: true }, huge]) {
      const { out } = await runReal("gdrive_file_create", driveInput("F1"), reply);
      expect(out).toEqual({ status: "unavailable", reason: "failed" });
    }
  });

  test("a folder name with ESC, RLO and LF is sanitised", async () => {
    const { out } = await runReal(
      "gdrive_file_create",
      driveInput("F1"),
      mcp({ ...DRIVE_FOLDER, name: HOSTILE }),
    );
    if (out?.status !== "ok") throw new Error("expected ok");
    const json = JSON.stringify(out);
    expect(json).not.toContain(RLO);
    expect(json).not.toContain(ESC);
    const lines = renderConnectorWritePreviewLines({
      ...previewFor("gdrive_file_create", driveInput("F1")),
      before: out,
    });
    expect(lines.some((l) => l.startsWith("Approved"))).toBe(false);
    for (const l of lines) expect(l.includes("\n"), l).toBe(false);
  });

  test("every value is at most 1,000 code points plus the marker, over every case", () => {
    const long = "n".repeat(5000);
    const cases = [
      DRIVE_FOLDER,
      MY_DRIVE,
      { ...DRIVE_FOLDER, name: long },
      { ...DRIVE_FOLDER, mimeType: long },
      { ...DRIVE_FOLDER, owners: [{ emailAddress: long }, { emailAddress: "b" }] },
      { ...DRIVE_FOLDER, shared: true, trashed: true },
    ];
    const markerMax = codePointLength(" (99999 more characters not shown)");
    for (const c of cases) {
      for (const f of select(mcp(c))) {
        expect(codePointLength(f.value), f.label).toBeLessThanOrEqual(
          BEFORE_EXCERPT_MAX_CHARS + markerMax,
        );
      }
    }
  });

  test("a plain-object reply works too (no MCP envelope)", () => {
    expect(field(select(DRIVE_FOLDER), "Folder")).toBe("Team notes");
  });
});
