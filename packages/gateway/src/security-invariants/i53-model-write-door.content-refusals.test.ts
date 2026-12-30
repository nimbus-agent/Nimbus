import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readSplitModule, SRC_ROOT } from "../../test/helpers/security-invariants.ts";
import {
  COMMIT_CREDENTIAL_REFUSAL,
  COMMIT_PATH_REFUSAL,
} from "../connectors/connector-writes/commit-paths.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import {
  modelWriteRefusal,
  REMOTE_CONTENT_REFUSAL,
  remoteContentScannedRows,
} from "../connectors/connector-writes/model-write-refusals.ts";
import { gatewayFields } from "../engine/pinned-state.ts";

const REFUSALS = "packages/gateway/src/connectors/connector-writes/model-write-refusals.ts";

describe("I53 / I28 — B3r: remote content in drafts, pages, notes and markup files is refused on both doors", () => {
  /** The comment-free body of `name` (a top-level function) in `src`. */
  function bodyOf(src: string, name: string): string {
    const at = src.indexOf(`export function ${name}(`);
    expect(at, name).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf("\n}\n", at));
  }

  test("I53: messagingDestinationRefusal calls remoteContentRefusal after the scoped label, before the null field", async () => {
    const body = bodyOf(stripComments(await read(REFUSALS)), "messagingDestinationRefusal");
    const scoped = body.indexOf("refusesGitlabScopedLabel(");
    const remote = body.indexOf("remoteContentRefusal(toolId, input)");
    const nullField = body.indexOf("nullOptionalFieldCheck(");
    expect(scoped).toBeGreaterThan(-1);
    expect(remote).toBeGreaterThan(scoped);
    expect(nullField).toBeGreaterThan(remote);
  });

  test("I28: modelWriteRefusal calls messagingDestinationRefusal first, so the agent door (which runs it since AD3b) gets the rule", async () => {
    const model = bodyOf(stripComments(await read(REFUSALS)), "modelWriteRefusal");
    const first = model.indexOf(
      "= messagingDestinationRefusal(toolId, input, { chatops: ctx.chatops });",
    );
    expect(first).toBeGreaterThan(0);
    expect(model.slice(0, first)).not.toContain("return");
  });

  test("the rule calls the detector with exactly two arguments (the tripwire seam is unreachable)", async () => {
    const src = stripComments(await readSplitModule(REFUSALS));
    const calls = src.split("remoteContentIn(").length - 1;
    expect(calls).toBe(1);
    expect(src).toMatch(/remoteContentIn\(format, text\)/);
  });

  test("behaviour: an Outlook HTML pixel, and a Confluence ri:url image, through the door check", () => {
    expect(
      modelWriteRefusal(
        "outlook_draft_create",
        { to: "a@x.com", subject: "S", body: "<img src=https://h/p.gif>", contentType: "html" },
        { chatops: undefined, kb: undefined },
      ),
    ).toBe(REMOTE_CONTENT_REFUSAL);
    expect(
      modelWriteRefusal(
        "confluence_page_append",
        { pageId: "1", storageHtml: '<ac:image><ri:url ri:value="https://h/x.png"/></ac:image>' },
        { chatops: undefined, kb: undefined },
      ),
    ).toBe(REMOTE_CONTENT_REFUSAL);
  });
});

describe("I53 / I28 - B3w: sent mail, Teams and forge Markdown cannot load remote content", () => {
  test("the eleven B3w rows are scanned", () => {
    const rows = new Set(remoteContentScannedRows());
    for (const id of [
      "outlook_mail_send",
      "teams_message_post",
      "teams_message_post_chat",
      "github_issue_comment_create",
      "github_issue_create",
      "gitlab_issue_note_create",
      "gitlab_mr_note_create",
      "gitlab_issue_create",
      "linear_comment_create",
      "linear_issue_create",
      "linear_issue_update",
    ]) {
      expect(rows.has(id), id).toBe(true);
    }
  });

  test("behaviour: an HTML Outlook send (an owner-door row), a GitHub comment image (the agent and model doors)", () => {
    expect(
      modelWriteRefusal(
        "outlook_mail_send",
        { to: "a@x.com", subject: "S", body: "<img src=https://h/p.gif>", contentType: "html" },
        { chatops: undefined, kb: undefined },
      ),
    ).toBe(REMOTE_CONTENT_REFUSAL);
    expect(
      modelWriteRefusal(
        "github_issue_comment_create",
        { owner: "o", repo: "r", issueNumber: 1, body: "![](https://h/p.gif)" },
        { chatops: undefined, kb: undefined },
      ),
    ).toBe(REMOTE_CONTENT_REFUSAL);
  });
});

describe("I53 / I54 - D1c: a commit the model proposes is refused for a CI, hook or credential path and never carries the bound head", () => {
  const COMMIT_FILES = [{ path: ".github/workflows/ci.yml", content: "on: push\n" }];

  test("modelWriteRefusal calls commitModelRefusal after the messaging check, and the agent door runs it (AD3b)", async () => {
    const src = stripComments(await read(REFUSALS));
    const model = src.slice(src.indexOf("export function modelWriteRefusal("));
    expect(model).toMatch(
      /messagingDestinationRefusal\([\s\S]*commitModelRefusal\(toolId, input\)[\s\S]*knowledgeBaseRefusal\(/,
    );
    expect(stripComments(await readSplitModule(REFUSALS))).not.toContain("actDoorRefusal");
  });

  test("behaviour: a workflow path, a CODEOWNERS file and a credential are refused (the model door and, since AD3b, the agent door)", () => {
    const model = (files: unknown) =>
      modelWriteRefusal(
        "github_file_commit",
        { owner: "o", repo: "r", branch: "b", message: "m", files },
        { chatops: undefined, kb: undefined },
      );
    expect(model(COMMIT_FILES)).toBe(COMMIT_PATH_REFUSAL);
    expect(model([{ path: "docs/CODEOWNERS", content: "x" }])).toBe(COMMIT_PATH_REFUSAL);
    const token = `gh${"p_"}${"a".repeat(36)}`;
    expect(model([{ path: "a.ts", content: token }])).toBe(COMMIT_CREDENTIAL_REFUSAL);
    expect(model([{ path: "a.ts", content: "ok" }])).toBeUndefined();
  });

  test("both doors drop every field the gateway fills in from the offered schema", async () => {
    const door = async (...path: string[]) =>
      stripComments(await readFile(join(SRC_ROOT, ...path), "utf8"));
    expect(await door("engine", "connector-write-agent-tools.ts")).toContain(
      'offeredInputSchema(entry["inputSchema"], gatewayFields(row))',
    );
    expect(await door("connectors", "connector-writes", "agent-door-describe.ts")).toContain(
      "offeredInputJsonSchema(entrySchema, gatewayFields(row))",
    );
    const filled = CONNECTOR_WRITE_ROWS.filter((r) => r.bound ?? r.before?.pinAs);
    expect(filled.length).toBeGreaterThan(0);
    for (const r of filled) {
      const bound = (r.bound?.binds ?? []).map((b) => b.field);
      const pinned = r.before?.pinAs === undefined ? [] : [r.before.pinAs];
      expect(gatewayFields(r), r.toolId).toEqual([...bound, ...pinned]);
      expect(gatewayFields(r), r.toolId).not.toEqual([]);
    }
  });

  test("no bound row is proposable with an empty door table: an agent reaches one only on I58's approved basis (the owner approved it by name; the executor's prompt shows its diff or plan)", async () => {
    const { Database } = await import("bun:sqlite");
    const { runIndexedSchemaMigrations } = await import("../index/migrations/runner.ts");
    const { createAgentDoor } = await import(
      "../connectors/connector-writes/agent-door-runtime.ts"
    );
    const bare = new Database(":memory:");
    runIndexedSchemaMigrations(bare, 97);
    const door = createAgentDoor({
      db: bare,
      enforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>() }) as never,
      listServerTools: async () => undefined,
      tribalKbConfig: () => undefined,
      userMcpPolicy: { userMcpModelAccessAllowed: () => false },
      isServiceConfigured: async () => true,
      now: () => 1,
    });
    for (const r of CONNECTOR_WRITE_ROWS.filter((row) => row.bound !== undefined)) {
      expect(door.verdict(r.actionType).kind, r.actionType).toBe("denied");
    }
    bare.close();
  });
});
