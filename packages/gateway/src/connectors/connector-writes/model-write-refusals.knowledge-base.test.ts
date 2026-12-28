// The knowledge base as a destination: every row and every spelling that names it.
import { describe, expect, test } from "bun:test";

import {
  CHATOPS_CHANNEL_REFUSAL,
  isKnowledgeBaseCapableRow,
  KNOWLEDGE_BASE_REFUSAL,
  KNOWLEDGE_BASE_UNREADABLE_REFUSAL,
  messagingDestinationRefusal,
  modelWriteRefusal,
  scannedTextKeys,
  type TribalKbConfig,
} from "./model-write-refusals.ts";
import {
  chatops,
  KB,
  NONE,
  NOTION_ID_CANONICAL,
  slack,
} from "./testing/model-write-refusals.test-helpers.ts";

/**
 * Clean bodies for the page rows B3r scans: their real schemas require the body, and these KB
 * tests are about targets, so a missing body (which the remote-content rule refuses) is filled.
 */
const CLEAN_BODY: Readonly<Record<string, Record<string, unknown>>> = {
  notion_page_update: { propertiesJson: "{}" },
  notion_block_append: { childrenJson: "[]" },
  confluence_page_create: { storageHtml: "<p>x</p>" },
  confluence_page_update: { storageHtml: "<p>x</p>" },
  confluence_page_append: { storageHtml: "<p>x</p>" },
  confluence_comment_add: { storageHtml: "<p>x</p>" },
};
function withCleanBody(toolId: string, input: Record<string, unknown>): Record<string, unknown> {
  return { ...(CLEAN_BODY[toolId] ?? {}), ...input };
}

const kb = (
  toolId: string,
  input: Record<string, unknown>,
  config: TribalKbConfig | undefined = KB,
) => modelWriteRefusal(toolId, withCleanBody(toolId, input), { chatops: NONE, kb: config });

describe("F4: the knowledge base", () => {
  test("an UNREADABLE [tribal] config refuses every KB-capable row, and only those; an absent one refuses none", () => {
    const unreadable = { unreadable: true } as const;
    for (const [tool, input] of [
      ["notion_page_update", { pageId: "ffff" }],
      ["notion_page_create", { parentPageId: "ffff" }],
      ["notion_block_append", { parentBlockId: "ffff" }],
      ["notion_comment_create", { pageId: "ffff" }],
      ["confluence_page_update", { pageId: "99" }],
      ["confluence_page_append", { pageId: "99" }],
      ["confluence_page_create", { parentPageId: "99" }],
    ] as const) {
      expect(kb(tool, input, unreadable), tool).toBe(KNOWLEDGE_BASE_UNREADABLE_REFUSAL);
      expect(
        modelWriteRefusal(tool, withCleanBody(tool, input), { chatops: NONE, kb: undefined }),
        tool,
      ).toBeUndefined();
    }
    expect(kb("jira_comment_add", { issueKey: "N-1" }, unreadable)).toBeUndefined();
  });

  test("every Notion KB-capable key naming the KB database is refused, in any spelling", () => {
    expect(kb("notion_page_create", { parentPageId: NOTION_ID_CANONICAL })).toBe(
      KNOWLEDGE_BASE_REFUSAL,
    );
    expect(kb("notion_page_update", { pageId: "1a2b3c4d-5e6f-7a8b-9c0d-112233445566" })).toBe(
      KNOWLEDGE_BASE_REFUSAL,
    );
    expect(kb("notion_block_append", { parentBlockId: NOTION_ID_CANONICAL.toUpperCase() })).toBe(
      KNOWLEDGE_BASE_REFUSAL,
    );
    expect(
      kb("notion_comment_create", { pageId: `https://www.notion.so/KB-${NOTION_ID_CANONICAL}` }),
    ).toBe(KNOWLEDGE_BASE_REFUSAL);
  });

  test("a Notion write elsewhere is allowed (positive control), and a non-string target is refused", () => {
    expect(
      kb("notion_page_create", { parentPageId: "ffffffffffffffffffffffffffffffff" }),
    ).toBeUndefined();
    expect(kb("notion_block_append", { parentBlockId: "ffff" })).toBeUndefined();
    expect(kb("notion_block_append", { parentBlockId: 7 })).toBe(KNOWLEDGE_BASE_REFUSAL);
  });

  test("Confluence: a page create in the KB space under the KB parent is refused; elsewhere allowed", () => {
    expect(
      kb("confluence_page_create", {
        spaceKey: "kb",
        title: "t",
        storageHtml: "x",
        parentPageId: "98765",
      }),
    ).toBe(KNOWLEDGE_BASE_REFUSAL);
    expect(
      kb("confluence_page_create", {
        spaceKey: "KB",
        title: "t",
        storageHtml: "x",
        parentPageId: "11111",
      }),
    ).toBeUndefined();
    expect(
      kb("confluence_page_create", { spaceKey: "ENG", title: "t", storageHtml: "x" }),
    ).toBeUndefined();
  });

  test("Confluence: a non-canonical page id cannot be proven distinct and is refused (positive control: canonical other id)", () => {
    for (const v of ["098765", "0", "", "98765 ", " 98765", "9876x", "https://x/98765"]) {
      expect(kb("confluence_comment_add", { pageId: v }), v).toBe(KNOWLEDGE_BASE_REFUSAL);
    }
    expect(kb("confluence_comment_add", { pageId: "12345" })).toBeUndefined();
    expect(kb("confluence_page_create", { parentPageId: "012345" })).toBe(KNOWLEDGE_BASE_REFUSAL);
  });

  test("an empty configured Notion database id or Confluence parent refuses nothing", () => {
    expect(
      kb("notion_block_append", { parentBlockId: "x" }, { notion: { databaseId: " - " } }),
    ).toBeUndefined();
    expect(
      kb(
        "confluence_comment_add",
        { pageId: "0" },
        { confluence: { spaceKey: "K", parentPageId: " " } },
      ),
    ).toBeUndefined();
  });

  test("a configured ChatOps entry that does not canonicalise is still compared raw", () => {
    const odd = chatops({ "%E0%A4%A": [] });
    expect(slack("%E0%A4%A", odd)).toBe(CHATOPS_CHANNEL_REFUSAL);
    // A shape-unknown entry may belong to any platform: no Slack id can be proven distinct.
    expect(slack("C9999ZZZZ", odd)).toBe(CHATOPS_CHANNEL_REFUSAL);
  });

  test("Confluence: overwriting or commenting on the KB parent page is refused", () => {
    expect(
      kb("confluence_page_update", {
        pageId: " 98765 ",
        versionNumber: 2,
        title: "t",
        storageHtml: "x",
      }),
    ).toBe(KNOWLEDGE_BASE_REFUSAL);
    expect(kb("confluence_comment_add", { pageId: "98765", storageHtml: "x" })).toBe(
      KNOWLEDGE_BASE_REFUSAL,
    );
    expect(kb("confluence_comment_add", { pageId: "12345", storageHtml: "x" })).toBeUndefined();
  });

  test("no KB configured: nothing is refused for it", () => {
    expect(
      modelWriteRefusal(
        "notion_page_create",
        { parentPageId: NOTION_ID_CANONICAL },
        { chatops: NONE, kb: undefined },
      ),
    ).toBeUndefined();
    expect(kb("confluence_comment_add", { pageId: "98765" }, {})).toBeUndefined();
  });
});

// ---- B3: the KB-target refusal on every page row (plan R5, Review Focus 1) --------------------

const B3_KB: TribalKbConfig = {
  notion: { databaseId: "0123abcd-0123-abcd-0123-abcd0123abcd" },
  confluence: { spaceKey: "KB", parentPageId: "4242" },
};
const B3_NOTION_KB = "0123abcd0123abcd0123abcd0123abcd";
const B3_NOTION_OTHER = "ffffffffffffffffffffffffffffffff";
const NOTION_SPELLINGS: readonly unknown[] = [
  B3_NOTION_KB,
  "0123abcd-0123-abcd-0123-abcd0123abcd",
  B3_NOTION_KB.toUpperCase(),
  `https://www.notion.so/Team-KB-${B3_NOTION_KB}`,
  42,
];
const CONFLUENCE_SPELLINGS: readonly unknown[] = [
  "4242",
  " 4242 ",
  "04242",
  4242,
  "https://acme.atlassian.net/wiki/spaces/KB/pages/4242",
];

/** The B3 page rows, the key that names their target, and a clean rest of the input. */
const B3_PAGE_ROWS: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ["notion_page_create", "parentPageId", { title: "t" }],
  ["notion_page_update", "pageId", { propertiesJson: "{}" }],
  ["notion_block_append", "parentBlockId", { childrenJson: "[]" }],
  ["confluence_page_create", "parentPageId", { spaceKey: "ENG", title: "t", storageHtml: "x" }],
  ["confluence_page_update", "pageId", { versionNumber: 1, title: "t", storageHtml: "x" }],
  ["confluence_page_append", "pageId", { storageHtml: "x" }],
];

const B3_DRAFT_ROWS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["gmail_draft_create", { to: "a@x.com", subject: "s", body: "@all <!channel>" }],
  ["apple_mail_draft_create", { to: "a@x.com", subject: "s", body: "@here" }],
  [
    "outlook_draft_create",
    { to: "a@x.com", subject: "s", body: "<at>x</at>", contentType: "html" },
  ],
];

describe("B3: the KB-target refusal covers every page row (plan R5)", () => {
  const refusal = (toolId: string, input: Record<string, unknown>, cfg = B3_KB) =>
    modelWriteRefusal(toolId, input, { chatops: NONE, kb: cfg });

  test("every page row naming the KB destination, in every spelling, is refused", () => {
    for (const [toolId, key, rest] of B3_PAGE_ROWS) {
      const spellings = toolId.startsWith("notion") ? NOTION_SPELLINGS : CONFLUENCE_SPELLINGS;
      for (const v of spellings) {
        expect(refusal(toolId, { ...rest, [key]: v }), `${toolId} ${String(v)}`).toBe(
          KNOWLEDGE_BASE_REFUSAL,
        );
      }
    }
  });

  test("another canonical id is allowed; no KB configured refuses nothing", () => {
    for (const [toolId, key, rest] of B3_PAGE_ROWS) {
      const other = toolId.startsWith("notion") ? B3_NOTION_OTHER : "12345";
      expect(refusal(toolId, { ...rest, [key]: other }), toolId).toBeUndefined();
      const kbValue = toolId.startsWith("notion") ? B3_NOTION_KB : "4242";
      expect(
        modelWriteRefusal(toolId, { ...rest, [key]: kbValue }, { chatops: NONE, kb: undefined }),
        toolId,
      ).toBeUndefined();
      expect(refusal(toolId, { ...rest, [key]: kbValue }, {}), toolId).toBeUndefined();
    }
  });

  test("stated bound: a Confluence create in the KB space with no parent is not refused", () => {
    expect(
      refusal("confluence_page_create", { spaceKey: "KB", title: "t", storageHtml: "x" }),
    ).toBeUndefined();
  });

  test("every page row is KB-capable; no draft row is", () => {
    for (const [toolId] of B3_PAGE_ROWS)
      expect(isKnowledgeBaseCapableRow(toolId), toolId).toBe(true);
    for (const [toolId] of B3_DRAFT_ROWS) {
      expect(isKnowledgeBaseCapableRow(toolId), toolId).toBe(false);
    }
  });

  test("the messaging check refuses none of the nine, clean, KB-targeted or with mentions (R6)", () => {
    const mentions = [
      "@all @here <p>@channel</p>",
      '<ac:link><ri:user ri:account-id="5b10ac8d82e05b22cc7d4ef5"/></ac:link>',
      JSON.stringify([
        {
          type: "paragraph",
          paragraph: {
            rich_text: [{ type: "mention", mention: { type: "user", user: { id: "u" } } }],
          },
        },
      ]),
    ];
    const mentionsFor = (toolId: string): readonly string[] => {
      if (toolId === "notion_page_update") return [];
      return toolId === "notion_block_append" ? mentions.slice(2) : mentions;
    };
    for (const [toolId, key, rest] of B3_PAGE_ROWS) {
      const kbValue = toolId.startsWith("notion") ? B3_NOTION_KB : "4242";
      const bodyKey = Object.keys(rest).find((k) => k !== "spaceKey" && k !== "title") ?? "title";
      for (const input of [
        { ...rest, [key]: "12345" },
        { ...rest, [key]: kbValue },
        // Notion bodies are JSON (B3r refuses one that does not parse), so only the JSON mention.
        ...mentionsFor(toolId).map((m) => ({ ...rest, [key]: "12345", [bodyKey]: m })),
      ]) {
        expect(
          messagingDestinationRefusal(toolId, input, { chatops: NONE }),
          `${toolId} ${JSON.stringify(input)}`,
        ).toBeUndefined();
        expect(scannedTextKeys(toolId), toolId).toEqual([]);
      }
    }
    for (const [toolId, input] of B3_DRAFT_ROWS) {
      expect(messagingDestinationRefusal(toolId, input, { chatops: NONE }), toolId).toBeUndefined();
      expect(refusal(toolId, input), toolId).toBeUndefined();
    }
  });
});

describe("B3: the model door's KB rules apply to an agent proposal too (AD3b: one check for both)", () => {
  const KB3 = {
    notion: { databaseId: "0123abcd0123abcd0123abcd0123abcd" },
    confluence: { spaceKey: "KB", parentPageId: "4242" },
  } satisfies TribalKbConfig;

  test("a page write aimed at the KB destination is refused", () => {
    const aimed: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["notion_page_create", { parentPageId: "0123abcd0123abcd0123abcd0123abcd" }],
      ["notion_page_update", { pageId: "0123ABCD-0123-abcd-0123-abcd0123abcd" }],
      ["confluence_page_create", { parentPageId: " 4242 " }],
      ["confluence_page_append", { pageId: 4242 }],
    ];
    for (const [toolId, target] of aimed) {
      expect(
        modelWriteRefusal(toolId, withCleanBody(toolId, target), { chatops: NONE, kb: KB3 }),
        toolId,
      ).toBe(KNOWLEDGE_BASE_REFUSAL);
    }
  });
});
