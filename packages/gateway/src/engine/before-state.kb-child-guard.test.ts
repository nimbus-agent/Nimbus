import { describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { KNOWLEDGE_BASE_CHILD_REFUSAL } from "../connectors/connector-writes/model-write-refusals.ts";
import type { BeforeGuardContext } from "../connectors/connector-writes/types.ts";
import {
  BEFORE_READ_HITL_REFUSAL,
  BEFORE_STATE_TIMEOUT_MS,
  createBeforeStateRunner,
} from "./before-state.ts";
import {
  deferred,
  fakeClock,
  KB_CTX,
  mcpReply,
  opsByTool,
  throwing,
} from "./testing/before-state.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

// ---- B3: the KB-child guard on the real rows (OR-B3-3, R11) -----------------------------------

const KB_CHILD_REFUSED = { status: "refused", reason: KNOWLEDGE_BASE_CHILD_REFUSAL } as const;
const KB_DB = "0123abcd0123abcd0123abcd0123abcd";

function notionWrite(toolId: "notion_page_update" | "notion_block_append"): PlannedAction {
  const input =
    toolId === "notion_page_update"
      ? { pageId: "ffffffffffffffffffffffffffffffff", propertiesJson: "{}" }
      : { parentBlockId: "ffffffffffffffffffffffffffffffff", childrenJson: "[]" };
  return {
    type: toolId === "notion_page_update" ? "notion.page.update" : "notion.block.append",
    origin: "model",
    payload: { mcpToolId: `notion_${toolId}`, input },
  };
}

function confluenceWrite(
  toolId: "confluence_page_update" | "confluence_page_append",
): PlannedAction {
  const input =
    toolId === "confluence_page_update"
      ? { pageId: "123", versionNumber: 7, title: "t", storageHtml: "<p>x</p>" }
      : { pageId: "123", storageHtml: "<p>x</p>" };
  return {
    type: toolId === "confluence_page_update" ? "confluence.page.update" : "confluence.page.append",
    origin: "model",
    payload: { mcpToolId: `confluence_${toolId}`, input },
  };
}

const notionPage = (parent: unknown) =>
  mcpReply({
    page: {
      ...(parent === undefined ? {} : { parent }),
      properties: { Name: { type: "title", title: [{ plain_text: "Runbook" }] } },
    },
    blockChildren: { results: [], has_more: false },
  });

const confluencePage = (space: unknown, ancestors?: unknown) =>
  mcpReply({
    title: "Runbook",
    ...(space === undefined ? {} : { space }),
    version: { number: 7 },
    body: { storage: { value: "<p>old</p>" } },
    ...(ancestors === undefined ? {} : { ancestors }),
  });

const UNAVAILABLE = { status: "unavailable", reason: "failed" } as const;

describe("the KB-child guard on the real page rows (OR-B3-3)", () => {
  const runner = (guardContext?: () => BeforeGuardContext) =>
    createBeforeStateRunner(
      guardContext === undefined
        ? { rows: CONNECTOR_WRITE_ROWS }
        : { rows: CONNECTOR_WRITE_ROWS, guardContext },
    );

  for (const toolId of ["notion_page_update", "notion_block_append"] as const) {
    describe(toolId, () => {
      const read = (reply: unknown, guardContext: () => BeforeGuardContext = () => KB_CTX) =>
        runner(guardContext).read(
          notionWrite(toolId),
          opsByTool({ notion_notion_page_get: reply }),
        );

      test("a page in the KB database (hyphenated, upper-case) is refused before any prompt", async () => {
        for (const id of [
          "0123abcd-0123-abcd-0123-abcd0123abcd",
          "0123ABCD0123ABCD0123ABCD0123ABCD",
          KB_DB,
        ]) {
          expect(await read(notionPage({ type: "database_id", database_id: id })), id).toEqual(
            KB_CHILD_REFUSED,
          );
        }
      });

      test("another database, a page or a workspace parent: the before fields", async () => {
        for (const parent of [
          { type: "database_id", database_id: "ffffffffffffffffffffffffffffffff" },
          { type: "page_id", page_id: "p" },
          { type: "workspace", workspace: true },
        ]) {
          expect((await read(notionPage(parent)))?.status, JSON.stringify(parent)).toBe("ok");
        }
      });

      test("no parent, page null, a database parent without an id, a failed or isError read: refused", async () => {
        for (const reply of [
          notionPage(undefined),
          mcpReply({ page: null, blockChildren: { results: [] } }),
          notionPage({ type: "database_id" }),
          { ...notionPage({ type: "page_id" }), isError: true },
          notionPage({ type: "data_source_id", data_source_id: KB_DB }),
          notionPage({
            type: "data_source_id",
            data_source_id: "ffffffffffffffffffffffffffffffff",
          }),
          throwing("boom"),
          throwing("Tool not found"),
        ]) {
          expect(await read(reply)).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("an unlisted, policy-refused or slow read: refused", async () => {
        const reply = notionPage({ type: "page_id" });
        expect(
          await runner(() => KB_CTX).read(
            notionWrite(toolId),
            opsByTool({ notion_notion_page_get: reply }),
            { readerUnlisted: true },
          ),
        ).toEqual(KB_CHILD_REFUSED);
        expect(
          await runner(() => KB_CTX).read(
            notionWrite(toolId),
            opsByTool({ notion_notion_page_get: reply }, [], () => ({
              status: "rejected",
              reason: BEFORE_READ_HITL_REFUSAL,
            })),
          ),
        ).toEqual(KB_CHILD_REFUSED);
        const clock = fakeClock();
        const slow = deferred<unknown>();
        const pending = createBeforeStateRunner({
          rows: CONNECTOR_WRITE_ROWS,
          timers: clock.timers,
          guardContext: () => KB_CTX,
        }).read(notionWrite(toolId), { gate: async () => "proceed", dispatch: () => slow.promise });
        await Bun.sleep(0);
        clock.advance(BEFORE_STATE_TIMEOUT_MS);
        expect(await pending).toEqual(KB_CHILD_REFUSED);
        slow.resolve(reply);
      });

      test("a throwing or absent guardContext, or a malformed kb, applies the guard and refuses", async () => {
        const ok = notionPage({ type: "page_id" });
        for (const bad of [null, "x", []]) {
          expect(
            await read(ok, () => ({ kb: bad }) as unknown as BeforeGuardContext),
            JSON.stringify(bad),
          ).toEqual(KB_CHILD_REFUSED);
        }
        expect(
          await read(ok, () => {
            throw new Error("config");
          }),
        ).toEqual(KB_CHILD_REFUSED);
        expect(
          await runner().read(notionWrite(toolId), opsByTool({ notion_notion_page_get: ok })),
        ).toEqual(KB_CHILD_REFUSED);
      });

      test("no Notion KB: the guard does not apply, even when the read fails", async () => {
        const noNotion = () => ({ kb: { confluence: KB_CTX.kb.confluence } });
        expect(await read(throwing("boom"), noNotion)).toEqual(UNAVAILABLE);
        expect(await read(throwing("boom"), () => ({ kb: undefined }))).toEqual(UNAVAILABLE);
        const inDb = notionPage({ type: "database_id", database_id: KB_DB });
        expect((await read(inDb, noNotion))?.status).toBe("ok");
      });
    });
  }

  for (const toolId of ["confluence_page_update", "confluence_page_append"] as const) {
    describe(toolId, () => {
      const read = (reply: unknown, guardContext: () => BeforeGuardContext = () => KB_CTX) =>
        runner(guardContext).read(
          confluenceWrite(toolId),
          opsByTool({ confluence_confluence_page_get: reply }),
        );

      test("in the KB space without ancestors (the 0.4.0 shape): refused, kb vs KB too", async () => {
        for (const key of ["KB", "kb", " KB "]) {
          expect(await read(confluencePage({ key })), key).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("in the KB space with the KB parent first, last, in the middle, or as a number: refused", async () => {
        for (const ancestors of [
          [{ id: "4242" }, { id: "1" }],
          [{ id: "1" }, { id: "4242" }],
          [{ id: "1" }, { id: " 4242 " }, { id: "2" }],
          [{ id: 4242 }],
        ]) {
          expect(
            await read(confluencePage({ key: "KB" }, ancestors)),
            JSON.stringify(ancestors),
          ).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("in the KB space with 0.5.0's ancestors not under the KB parent, or in another space: the before fields", async () => {
        for (const ancestors of [
          [
            { id: "1", title: "Home" },
            { id: "77", title: "Runbooks" },
          ],
          [{ id: "42420", title: null }],
          [],
        ]) {
          expect(
            (await read(confluencePage({ key: "KB" }, ancestors)))?.status,
            JSON.stringify(ancestors),
          ).toBe("ok");
        }
        expect((await read(confluencePage({ key: "ENG" })))?.status).toBe("ok");
        // Another space proves the page outside the KB whatever its ancestors look like.
        expect((await read(confluencePage({ key: "ENG" }, [{ id: null }, "junk"])))?.status).toBe(
          "ok",
        );
      });

      test("in the KB space with a null-id, malformed or non-canonical ancestor: refused", async () => {
        for (const ancestors of [
          [{ id: "1" }, { id: null, title: "Hidden" }],
          [{ id: "1" }, "junk", null, { id: "2" }],
          [{ title: "no id" }],
          [[{ id: "1" }]],
          [{ id: "" }],
          [{ id: "0" }],
          [{ id: "12a" }],
          [{ id: 9 }],
        ]) {
          expect(
            await read(confluencePage({ key: "KB" }, ancestors)),
            JSON.stringify(ancestors),
          ).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("the KB parent as an ancestor or as the page itself refuses in ANY space, beside junk too", async () => {
        for (const reply of [
          confluencePage({ key: "ENG" }, [{ id: "1" }, { id: "4242", title: "KB" }]),
          confluencePage({ key: "ENG" }, [{ id: null }, { id: "04242" }]),
          confluencePage({ key: "KB" }, ["junk", { id: 4242 }]),
          mcpReply({ id: "4242", title: "KB", space: { key: "ENG" }, ancestors: [] }),
          mcpReply({ id: " 4242 ", title: "KB", space: { key: "KB" }, ancestors: [] }),
        ]) {
          expect(await read(reply)).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("a KB parent id that is not canonical cannot be compared: refused in the KB space only", async () => {
        const odd = () => ({ kb: { confluence: { spaceKey: "KB", parentPageId: "kb-root" } } });
        expect(await read(confluencePage({ key: "KB" }, [{ id: "1" }]), odd)).toEqual(
          KB_CHILD_REFUSED,
        );
        expect((await read(confluencePage({ key: "ENG" }, [{ id: "1" }]), odd))?.status).toBe("ok");
      });

      test("space missing or not a string, ancestors not an array, a failed read: refused", async () => {
        for (const reply of [
          confluencePage(undefined),
          confluencePage({ key: 7 }),
          confluencePage({ key: "KB" }, { id: "1" }),
          throwing("boom"),
        ]) {
          expect(await read(reply)).toEqual(KB_CHILD_REFUSED);
        }
      });

      test("no Confluence KB: the guard does not apply, even when the read fails", async () => {
        const noConfluence = () => ({ kb: { notion: KB_CTX.kb.notion } });
        expect(await read(throwing("boom"), noConfluence)).toEqual(UNAVAILABLE);
        expect((await read(confluencePage({ key: "KB" }), noConfluence))?.status).toBe("ok");
      });

      test("an absent guardContext applies the guard and refuses", async () => {
        expect(
          await runner().read(
            confluenceWrite(toolId),
            opsByTool({ confluence_confluence_page_get: confluencePage({ key: "ENG" }) }),
          ),
        ).toEqual(KB_CHILD_REFUSED);
      });
    });
  }
});
