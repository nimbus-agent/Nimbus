import { describe, expect, test } from "bun:test";
import { itemPrimaryKey } from "../../../index/item-store.ts";
import { createOAuthConnectorTestSetup } from "../../../testing/bun-test-support.ts";
import { type GraphTeamsMessage, upsertChannelMessage } from "./api.ts";

// ---------------------------------------------------------------------------
// upsertChannelMessage
// ---------------------------------------------------------------------------
describe("upsertChannelMessage", () => {
  test("missing id (undefined): returns without upsert (L49 branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {};
    upsertChannelMessage(ctx, "t1", "c1", m, Date.now());
    const row = db.query("SELECT count(*) as n FROM item WHERE service = 'teams'").get() as {
      n: number;
    };
    expect(row.n).toBe(0);
  });

  test("empty string id: returns without upsert (L49 branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = { id: "" };
    upsertChannelMessage(ctx, "t1", "c1", m, Date.now());
    const row = db.query("SELECT count(*) as n FROM item WHERE service = 'teams'").get() as {
      n: number;
    };
    expect(row.n).toBe(0);
  });

  test("body.content is a string: used as preview source (L53 branch: body defined, content string)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg1",
      body: { content: "Hello world message", contentType: "text" },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT body_preview FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg1")) as { body_preview: string | null } | null;
    expect(row).not.toBeNull();
    expect(row?.body_preview).not.toBe("");
  });

  test("body undefined: content defaults to empty string (L53 branch: body undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = { id: "msg2" };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT body_preview, title FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg2")) as {
      body_preview: string | null;
      title: string;
    } | null;
    expect(row).not.toBeNull();
    // No preview, no fromName → title is "(message)" (L63/L64 branch)
    expect(row?.title).toBe("(message)");
  });

  test("displayName non-empty: fromName set (L57 branch: defined and non-empty)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg3",
      from: { user: { displayName: "Alice" } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg3")) as { title: string } | null;
    expect(row).not.toBeNull();
    // No body content, fromName=Alice → L66: "Message from Alice"
    expect(row?.title).toBe("Message from Alice");
  });

  test("displayName empty string: fromName remains null (L57 branch: displayName === '')", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg4",
      from: { user: { displayName: "" } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg4")) as { title: string } | null;
    // displayName is empty → fromName stays null → title is "(message)" (L63/L64)
    expect(row?.title).toBe("(message)");
  });

  test("displayName undefined: fromName remains null (L57 branch: undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg5",
      from: { user: { id: "uid-5" } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    // displayName undefined → fromName null; graphUserId "uid-5" is set → authorId resolved
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg5")) as { author_id: string | null } | null;
    expect(row).not.toBeNull();
    // graphUserId is non-empty → resolvePersonForSync called → non-null
    expect(row?.author_id).not.toBeNull();
  });

  test("preview non-empty: title derived from preview (L61 branch: trim !== '')", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg6",
      body: { content: "This is the message body text for preview", contentType: "text" },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg6")) as { title: string } | null;
    expect(row).not.toBeNull();
    // preview.trim() !== '' → L62: shortIndexedMessageTitleFromPreview
    expect(row?.title).not.toBe("(message)");
    expect(row?.title.length).toBeGreaterThan(0);
  });

  test("title exceeding 512 chars is truncated (L69 branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    // Generate a fromName long enough to push title > 512 (no body, from path L66: "Message from <name>")
    const longName = "A".repeat(520);
    const m: GraphTeamsMessage = {
      id: "msg7",
      from: { user: { displayName: longName } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT title FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg7")) as { title: string } | null;
    expect(row).not.toBeNull();
    expect(row?.title).toHaveLength(512);
  });

  test("graphUserId empty string: authorId is null (L75 branch: graphUserId === '')", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg8",
      from: { user: { displayName: "Bob", id: "" } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg8")) as { author_id: string | null } | null;
    // graphUserId="" → authorId=null (L75 branch: else null)
    expect(row?.author_id).toBeNull();
  });

  test("graphUserId undefined: authorId is null (L75 branch: graphUserId undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg9",
      from: { user: { displayName: "Carol" } },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg9")) as { author_id: string | null } | null;
    expect(row?.author_id).toBeNull();
  });

  test("lastModifiedDateTime defined: used for modifiedAt (L78 branch: defined path)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const isoTs = "2024-01-15T10:00:00Z";
    const m: GraphTeamsMessage = {
      id: "msg10",
      lastModifiedDateTime: isoTs,
      body: { content: "body text" },
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 9_999_999);
    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg10")) as { modified_at: number } | null;
    expect(row).not.toBeNull();
    // Should NOT be the fallback value
    expect(row?.modified_at).not.toBe(9_999_999);
  });

  test("lastModifiedDateTime undefined, createdDateTime defined: used via ?? (L78 branch)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg11",
      createdDateTime: "2024-02-20T12:00:00Z",
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 8_888_888);
    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg11")) as { modified_at: number } | null;
    expect(row).not.toBeNull();
    expect(row?.modified_at).not.toBe(8_888_888);
  });

  test("both undefined: modifiedAt falls back to now (L78 branch: both undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const now = 7_777_777;
    const m: GraphTeamsMessage = { id: "msg12" };
    upsertChannelMessage(ctx, "t1", "c1", m, now);
    const row = db
      .query("SELECT modified_at FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg12")) as { modified_at: number } | null;
    expect(row?.modified_at).toBe(now);
  });

  test("from is undefined: no displayName, no graphUserId (L57/L75 branches, from=undefined)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = { id: "msg13", body: { content: "" } };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT title, author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg13")) as {
      title: string;
      author_id: string | null;
    } | null;
    expect(row?.title).toBe("(message)");
    expect(row?.author_id).toBeNull();
  });

  test("graphUserId defined and displayName null: displayName fallback to graphUserId (L78 in resolvePersonForSync)", async () => {
    const { db, ctx } = await createOAuthConnectorTestSetup("microsoft", "teams");
    const m: GraphTeamsMessage = {
      id: "msg14",
      from: { user: { id: "gid-14" } }, // displayName undefined → fromName=null → displayName fallback to graphUserId
    };
    upsertChannelMessage(ctx, "t1", "c1", m, 1_000_000);
    const row = db
      .query("SELECT author_id FROM item WHERE id = ?")
      .get(itemPrimaryKey("teams", "t1:c1:msg14")) as { author_id: string | null } | null;
    expect(row?.author_id).not.toBeNull();
  });
});
