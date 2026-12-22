/**
 * B3r and B3w (plan Tasks 5 and 3): the remote-content refusal on both doors. Every structural
 * bypass form of both reviews (`testing/remote-content-fixtures.ts`), in the scanned field of a real
 * row, is refused identically by `messagingDestinationRefusal` and `modelWriteRefusal` (which the
 * agent door runs since AD3b); each allowed form passes both. Plus the row-level rules (field,
 * format, OPTIONAL Drive content, contentType, Drive type/name), the order pin, fail-closed throws,
 * the completeness tripwire. The source pin on the call is in `remote-content-source-pin.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import type { ChatopsPolicy } from "../../policy/types.ts";
import {
  REMOTE_CONTENT_ALLOWED_CASES,
  REMOTE_CONTENT_REFUSED_CASES,
} from "../testing/remote-content-fixtures.ts";
import {
  BROADCAST_MENTION_REFUSAL,
  CHATOPS_CHANNEL_REFUSAL,
  driveMarkupFormats,
  GITLAB_QUICK_ACTION_REFUSAL,
  KNOWLEDGE_BASE_REFUSAL,
  messagingDestinationRefusal,
  modelWriteRefusal,
  nullOptionalFieldRefusal,
  REMOTE_CONTENT_REFUSAL,
  remoteContentScannedRows,
  type TribalKbConfig,
} from "./model-write-refusals.ts";

/** ChatOps readable and binding nothing, so only the remote-content rule can refuse a Teams post. */
const NO_CHATOPS: ChatopsPolicy = { channels: new Map(), ownership: new Map() };

function doorRefusal(toolId: string, input: Readonly<Record<string, unknown>>): string | undefined {
  return modelWriteRefusal(toolId, input, { chatops: NO_CHATOPS, kb: undefined });
}

/** The same result through both entry points (the rule is in the shared check). */
function onAllDoors(toolId: string, input: Readonly<Record<string, unknown>>): string | undefined {
  const messaging = messagingDestinationRefusal(toolId, input, { chatops: NO_CHATOPS });
  expect(modelWriteRefusal(toolId, input, { chatops: NO_CHATOPS, kb: undefined })).toBe(messaging);
  return messaging;
}

describe("B3r and B3w: every bypass form of the reviews is refused on both doors (real rows)", () => {
  test("the fixture table covers every scanned row, refused and allowed", () => {
    const rows = new Set(REMOTE_CONTENT_REFUSED_CASES.map((c) => c.toolId));
    const allowed = new Set(REMOTE_CONTENT_ALLOWED_CASES.map((c) => c.toolId));
    for (const id of remoteContentScannedRows()) {
      expect(rows.has(id), id).toBe(true);
      expect(allowed.has(id), id).toBe(true);
    }
  });

  test.each(REMOTE_CONTENT_REFUSED_CASES.map((c) => [c.label, c] as const))(
    "refused: %s",
    (_label, c) => {
      expect(onAllDoors(c.toolId, c.input)).toBe(REMOTE_CONTENT_REFUSAL);
    },
  );

  test.each(REMOTE_CONTENT_ALLOWED_CASES.map((c) => [c.label, c] as const))(
    "allowed: %s",
    (_label, c) => {
      expect(onAllDoors(c.toolId, c.input)).toBeUndefined();
    },
  );
});

describe("B3r: the row rules (plan R1, R10, R11 and the coordinator's rulings)", () => {
  const PIXEL = "<img src=//h>";

  test("the refusal text is fixed and echoes nothing", () => {
    expect(REMOTE_CONTENT_REFUSAL).toBe(
      "the model cannot write a message, email, comment, draft, page, note or file that loads remote content (an external image, embed, frame or stylesheet) when it is opened; use a plain link instead",
    );
  });

  test("a required scanned key absent or not a string is refused", () => {
    for (const [toolId, key] of [
      ["outlook_draft_create", "body"],
      ["confluence_page_append", "storageHtml"],
      ["notion_block_append", "childrenJson"],
      ["notion_page_update", "propertiesJson"],
      ["obsidian_append_to_daily_note", "content"],
    ] as const) {
      const base: Record<string, unknown> =
        toolId === "outlook_draft_create" ? { contentType: "html" } : {};
      expect(onAllDoors(toolId, base), toolId).toBe(REMOTE_CONTENT_REFUSAL);
      expect(onAllDoors(toolId, { ...base, [key]: 7 }), toolId).toBe(REMOTE_CONTENT_REFUSAL);
      expect(onAllDoors(toolId, { ...base, [key]: null }), toolId).toBe(REMOTE_CONTENT_REFUSAL);
    }
  });

  test('Outlook: contentType absent or exactly "text" is not scanned; any other present value is', () => {
    const draft = (over: Record<string, unknown>) => ({
      to: "a@x.com",
      subject: "S",
      body: PIXEL,
      ...over,
    });
    expect(onAllDoors("outlook_draft_create", draft({}))).toBeUndefined();
    expect(onAllDoors("outlook_draft_create", draft({ contentType: "text" }))).toBeUndefined();
    for (const contentType of ["html", "HTML", null, 1, "Text", " text"]) {
      expect(onAllDoors("outlook_draft_create", draft({ contentType })), String(contentType)).toBe(
        REMOTE_CONTENT_REFUSAL,
      );
    }
  });

  test("Drive: content is OPTIONAL; the type OR the name decides the format", () => {
    const file = (over: Record<string, unknown>) => ({ name: "x", ...over });
    expect(
      onAllDoors(
        "gdrive_file_create",
        file({ mimeType: "text/html; charset=utf-8", content: PIXEL }),
      ),
    ).toBe(REMOTE_CONTENT_REFUSAL);
    expect(
      onAllDoors("gdrive_file_create", file({ mimeType: "text/plain", content: PIXEL })),
    ).toBeUndefined();
    expect(onAllDoors("gdrive_file_create", file({ mimeType: "text/html" }))).toBeUndefined();
    expect(
      onAllDoors("gdrive_file_create", file({ mimeType: "text/html", content: "" })),
    ).toBeUndefined();
    // A null content is the null-field text (that check runs after remote content).
    expect(onAllDoors("gdrive_file_create", file({ mimeType: "text/html", content: null }))).toBe(
      nullOptionalFieldRefusal("content"),
    );
    // A null type scans (fail closed); clean content then falls to the null-field text.
    expect(onAllDoors("gdrive_file_create", file({ mimeType: null, content: "plain" }))).toBe(
      nullOptionalFieldRefusal("mimeType"),
    );
    expect(onAllDoors("gdrive_file_create", file({ mimeType: null, content: PIXEL }))).toBe(
      REMOTE_CONTENT_REFUSAL,
    );
    // The name rule: `.svg` with no type scans; `.md` scans as Markdown.
    expect(onAllDoors("gdrive_file_create", { name: "logo.SVG", content: PIXEL })).toBe(
      REMOTE_CONTENT_REFUSAL,
    );
    expect(onAllDoors("gdrive_file_create", { name: "a.md", content: "![x](y)" })).toBe(
      REMOTE_CONTENT_REFUSAL,
    );
    expect(onAllDoors("gdrive_file_create", { name: "a.txt", content: "![x](y)" })).toBeUndefined();
    expect(driveMarkupFormats({ name: "a.md" })).toEqual(["obsidian-markdown"]);
    expect(driveMarkupFormats({ mimeType: "image/svg+xml", name: "a.md" })).toEqual([
      "drive-markup",
      "obsidian-markdown",
    ]);
    expect(driveMarkupFormats({})).toEqual([]);
    // Final review item 4: a markup type does not hide a Markdown name.
    expect(
      onAllDoors("gdrive_file_create", {
        mimeType: "text/html",
        name: "notes.md",
        content: "![](https://h/p.gif)",
      }),
    ).toBe(REMOTE_CONTENT_REFUSAL);
  });

  test("order (R10): remote content is reported before the KB-target text on the model door", () => {
    const kb: TribalKbConfig = { confluence: { spaceKey: "KB", parentPageId: "4242" } };
    const embed = {
      pageId: "4242",
      storageHtml: '<ac:image><ri:url ri:value="https://h/x.png"/></ac:image>',
    };
    expect(modelWriteRefusal("confluence_comment_add", embed, { chatops: undefined, kb })).toBe(
      REMOTE_CONTENT_REFUSAL,
    );
    const clean = { pageId: "4242", storageHtml: "<p>x</p>" };
    expect(modelWriteRefusal("confluence_comment_add", clean, { chatops: undefined, kb })).toBe(
      KNOWLEDGE_BASE_REFUSAL,
    );
  });

  test("a throw inside the rule refuses (an enumerable getter that throws)", () => {
    for (const [toolId, key] of [
      ["confluence_page_append", "storageHtml"],
      ["gdrive_file_create", "mimeType"],
      ["outlook_draft_create", "contentType"],
    ] as const) {
      const input: Record<string, unknown> = { pageId: "1", name: "x" };
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          throw new Error("x");
        },
      });
      expect(modelWriteRefusal(toolId, input, { chatops: NO_CHATOPS, kb: undefined }), toolId).toBe(
        REMOTE_CONTENT_REFUSAL,
      );
    }
  });
});

/** The B3w rows, with a clean input each (the scanned key is added per case). */
const B3W_ROWS: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ["outlook_mail_send", "body", { to: "a@x.com", subject: "S", contentType: "html" }],
  [
    "teams_message_post",
    "body",
    { teamId: "t", channelId: "19:other@thread.tacv2", contentType: "html" },
  ],
  ["teams_message_post_chat", "body", { chatId: "19:chat@thread.v2", contentType: "html" }],
  ["github_issue_comment_create", "body", { owner: "o", repo: "r", issueNumber: 1 }],
  ["github_issue_create", "body", { owner: "o", repo: "r", title: "T" }],
  ["gitlab_issue_note_create", "body", { projectPath: "g/r", issueIid: 7 }],
  ["gitlab_mr_note_create", "body", { projectPath: "g/r", mergeRequestIid: 9 }],
  ["gitlab_issue_create", "description", { projectPath: "g/r", title: "T" }],
  ["github_pr_create", "body", { owner: "o", repo: "r", head: "feat", base: "main", title: "T" }],
  ["github_pr_update", "body", { owner: "o", repo: "r", pullNumber: 3 }],
  [
    "gitlab_mr_create",
    "description",
    { projectPath: "g/r", sourceBranch: "feat", targetBranch: "main", title: "T" },
  ],
  ["gitlab_mr_update", "description", { projectPath: "g/r", mergeRequestIid: 4 }],
  ["linear_comment_create", "body", { issueId: "i" }],
  ["linear_issue_create", "description", { teamId: "t", title: "T" }],
  ["linear_issue_update", "description", { issueId: "i" }],
];
const OPTIONAL_B3W = new Set([
  "github_issue_create",
  "gitlab_issue_create",
  "github_pr_create",
  "github_pr_update",
  "gitlab_mr_create",
  "gitlab_mr_update",
  "linear_issue_create",
  "linear_issue_update",
]);

describe("B3w: the row rules (plan W2-W4, W11, Review Focus 1 and 5)", () => {
  const PIXEL = "<img src=//h>";

  test("every B3w row refuses an image and allows a plain link", () => {
    for (const [toolId, key, rest] of B3W_ROWS) {
      const image =
        toolId.startsWith("outlook") || toolId.startsWith("teams") ? PIXEL : "![](https://h/p.gif)";
      expect(onAllDoors(toolId, { ...rest, [key]: image }), toolId).toBe(REMOTE_CONTENT_REFUSAL);
      expect(
        onAllDoors(toolId, { ...rest, [key]: "see [the doc](https://h)" }),
        toolId,
      ).toBeUndefined();
    }
  });

  test('W4: rows 10-12 scan unless contentType is absent or exactly "text"', () => {
    for (const [toolId, key, rest] of B3W_ROWS.slice(0, 3)) {
      const { contentType: _ct, ...base } = rest;
      expect(onAllDoors(toolId, { ...base, [key]: PIXEL }), toolId).toBeUndefined();
      expect(
        onAllDoors(toolId, { ...base, [key]: PIXEL, contentType: "text" }),
        toolId,
      ).toBeUndefined();
      for (const contentType of ["html", "HTML", null, 42, ""]) {
        expect(
          onAllDoors(toolId, { ...base, [key]: PIXEL, contentType }),
          `${toolId} ${String(contentType)}`,
        ).toBe(REMOTE_CONTENT_REFUSAL);
      }
    }
  });

  test("Review Focus 1: the Outlook draft and send give the same verdict on every Outlook fixture", () => {
    const drafts = [...REMOTE_CONTENT_REFUSED_CASES, ...REMOTE_CONTENT_ALLOWED_CASES].filter(
      (c) => c.toolId === "outlook_draft_create",
    );
    expect(drafts.length).toBeGreaterThan(50);
    for (const c of drafts) {
      expect(onAllDoors("outlook_mail_send", c.input), c.label).toBe(
        onAllDoors("outlook_draft_create", c.input),
      );
    }
  });

  test("Review Focus 5: an optional key unset, empty or null is not scanned; a non-string is refused", () => {
    for (const [toolId, key, rest] of B3W_ROWS) {
      if (!OPTIONAL_B3W.has(toolId)) {
        // A required body absent is refused (by the broadcast scan first on the Teams, GitHub and
        // GitLab rows, which read the same key earlier in the chain).
        expect(onAllDoors(toolId, rest), `${toolId} required`).toBeDefined();
        continue;
      }
      expect(onAllDoors(toolId, rest), toolId).toBeUndefined();
      expect(onAllDoors(toolId, { ...rest, [key]: "" }), toolId).toBeUndefined();
      expect(onAllDoors(toolId, { ...rest, [key]: null }), toolId).toBeUndefined();
      // A present non-string is refused: by the broadcast scan first on GitHub and GitLab, which
      // reads the same optional key earlier in the chain, and by this rule on Linear.
      const nonString = onAllDoors(toolId, { ...rest, [key]: 42 });
      if (toolId.startsWith("linear")) expect(nonString, toolId).toBe(REMOTE_CONTENT_REFUSAL);
      else expect(nonString, toolId).toBe(BROADCAST_MENTION_REFUSAL);
    }
  });

  test("a throwing enumerable getter on each B3w row's body: the rule refuses where it reads first", () => {
    // The broadcast (B1) and quick-action (B2) scans read the Teams, GitHub and GitLab bodies
    // earlier in the shared chain and do not catch; there the throw propagates out of
    // `modelWriteRefusal` and the gate's verdict (capture-act.ts actionDestinationVerdict) refuses
    // it with its fixed text. MCP input is JSON, so a getter is only reachable in-process.
    const READ_EARLIER = new Set([
      "teams_message_post",
      "teams_message_post_chat",
      "github_issue_comment_create",
      "github_issue_create",
      "gitlab_issue_note_create",
      "gitlab_mr_note_create",
      "gitlab_issue_create",
      "github_pr_create",
      "github_pr_update",
      "gitlab_mr_create",
      "gitlab_mr_update",
    ]);
    for (const [toolId, key, rest] of B3W_ROWS) {
      const input: Record<string, unknown> = { ...rest };
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          throw new Error("x");
        },
      });
      if (READ_EARLIER.has(toolId)) {
        expect(() => doorRefusal(toolId, input), toolId).toThrow();
      } else {
        expect(doorRefusal(toolId, input), toolId).toBe(REMOTE_CONTENT_REFUSAL);
      }
    }
  });

  test("W11: combined cases report the earlier check", () => {
    expect(
      onAllDoors("gitlab_issue_note_create", {
        projectPath: "g/r",
        issueIid: 7,
        body: "/close\n![](https://h)",
      }),
    ).toBe(GITLAB_QUICK_ACTION_REFUSAL);
    expect(
      onAllDoors("github_issue_comment_create", {
        owner: "o",
        repo: "r",
        issueNumber: 1,
        body: "@org/team ![](https://h)",
      }),
    ).toBe(BROADCAST_MENTION_REFUSAL);
    const bound: ChatopsPolicy = {
      channels: new Map([
        ["19:abc@thread.tacv2", { namespace: "ns", unmapped: "refuse", notify: [] }],
      ]),
      ownership: new Map(),
    } as unknown as ChatopsPolicy;
    const teams = {
      teamId: "t",
      channelId: "19:abc@thread.tacv2",
      contentType: "html",
      body: PIXEL,
    };
    expect(messagingDestinationRefusal("teams_message_post", teams, { chatops: bound })).toBe(
      CHATOPS_CHANNEL_REFUSAL,
    );
    // A Linear update that sets assigneeId and carries an image: messaging runs first.
    expect(
      doorRefusal("linear_issue_update", {
        issueId: "i",
        assigneeId: "u",
        description: "![](https://h)",
      }),
    ).toBe(REMOTE_CONTENT_REFUSAL);
  });
});
