import { describe, expect, test } from "bun:test";
import { createGoogleDriveSyncable } from "../../../src/connectors/google-drive-sync.ts";
import { itemPrimaryKey } from "../../../src/index/item-store.ts";
import {
  CHANGES_LIST_RE,
  CURSOR_PREFIX,
  ENSURE_MCP,
  encodeCursor,
  FILES_LIST_PREFIX,
  FILES_LIST_RE,
  RELIST_DONE,
  START_TOKEN_RE,
  setupGoogleDriveSyncTests,
} from "./google-drive-sync.test-helpers.ts";

const scene = setupGoogleDriveSyncTests();
const { driveCtx } = scene;

// ─── Additional branch-coverage tests (B6) ──────────────────────────────────

describe("google-drive-sync — cursor decode extra branches (L79, L109)", () => {
  test("init_list cursor with listToken as a number → throws 'corrupt cursor' (L79 non-null non-string branch)", async () => {
    // L79: listToken !== null && typeof listToken !== "string" → return undefined → corrupt cursor
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 1, phase: "init_list", t0: "abc", listToken: 42 }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("cursor with v=2 → throws 'corrupt cursor' (L109 v !== 1 branch)", async () => {
    // L109: r["v"] !== 1 → return undefined → corrupt cursor
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 2, phase: "init_list", t0: "abc", listToken: null }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("init_list cursor with null listToken → passes through as null listToken (L459)", async () => {
    // L459: v1.listToken ?? undefined → listToken is null → undefined passed to listFilesPage (no pageToken param)
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
    const cur = encodeCursor({ v: 1, phase: "init_list", t0: "tokA", listToken: null });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    const filesCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(FILES_LIST_PREFIX),
    );
    expect(filesCalls).toHaveLength(1);
    // null listToken → no pageToken param in URL
    expect(filesCalls[0]?.url).not.toContain("pageToken=");
  });
});

describe("google-drive-sync — owner/email resolution branches (L133-L149)", () => {
  test("file with empty owners array → no author_id (L133 owners.length === 0)", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "f1", name: "file.txt", owners: [] }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ author_id: unknown }, []>(
        "SELECT author_id FROM item WHERE service = 'google_drive' AND external_id = 'f1'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.author_id).toBeNull();
  });

  test("file with owner missing emailAddress → no author_id (L141/L144 email === undefined)", async () => {
    // emailAddress absent → email = undefined → L144 return null
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "f2", name: "file.txt", owners: [{ displayName: "Alice" }] }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ author_id: unknown }, []>(
        "SELECT author_id FROM item WHERE service = 'google_drive' AND external_id = 'f2'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.author_id).toBeNull();
  });

  test("file with owner empty emailAddress → no author_id (L141 emailAddress === '' branch)", async () => {
    // emailAddress is "" → treated as undefined → email = undefined → null returned
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "f3", name: "file.txt", owners: [{ emailAddress: "", displayName: "Bob" }] }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ author_id: unknown }, []>(
        "SELECT author_id FROM item WHERE service = 'google_drive' AND external_id = 'f3'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.author_id).toBeNull();
  });

  test("file with owner email only (no displayName) → ownerName falls back to email (L143/L149)", async () => {
    // displayName absent → ownerName = undefined → L149 ownerName ?? email = email used as displayName
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "f4", name: "file.txt", owners: [{ emailAddress: "owner@example.com" }] }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ author_id: unknown }, []>(
        "SELECT author_id FROM item WHERE service = 'google_drive' AND external_id = 'f4'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.author_id).not.toBeNull();
  });

  test("file with owner email + displayName → both fields used (L143 truthy branch, L149 ownerName used)", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        {
          id: "f5",
          name: "file.txt",
          owners: [{ emailAddress: "owner@example.com", displayName: "Owner Person" }],
        },
      ],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ author_id: unknown }, []>(
        "SELECT author_id FROM item WHERE service = 'google_drive' AND external_id = 'f5'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.author_id).not.toBeNull();
  });
});

describe("google-drive-sync — upsertDriveFile field branches (L159, L163, L165-L169)", () => {
  test("trashed file via changes.list file.trashed (not removed=true) → delete (L207)", async () => {
    // L207: file.trashed === true in applyChange → deleteItemByServiceExternal
    scene.fixture.db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, 'google_drive', 'file', 'trashed-via-file', 'x', 'x', null, null, 1, null, '{}', 1, 0)`,
      [itemPrimaryKey("google_drive", "trashed-via-file")],
    );
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ file: { id: "trashed-via-file", name: "x.txt", trashed: true } }],
      newStartPageToken: "next-tok",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokX" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsDeleted).toBe(1);
    const row = scene.fixture.db
      .query("SELECT id FROM item WHERE id = ?")
      .get(itemPrimaryKey("google_drive", "trashed-via-file"));
    expect(row).toBeNull();
  });

  test("change with no file and removed=false → skip (L200 file === undefined)", async () => {
    // L200: file === undefined → return "skip"
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ removed: false }],
      newStartPageToken: "next-tok",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokY" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsDeleted).toBe(0);
    expect(res.itemsUpserted).toBe(0);
  });

  test("change file with empty id → skip (L204 id === '')", async () => {
    // L204: id === "" → return "skip"
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ file: { id: "", name: "x.txt" } }],
      newStartPageToken: "next-tok",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokZ" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsUpserted).toBe(0);
    expect(res.itemsDeleted).toBe(0);
  });

  test("change file with missing id → skip (L204 id === undefined)", async () => {
    // L204: id === undefined → return "skip"
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ file: { name: "x.txt" } }],
      newStartPageToken: "next-tok",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokW" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsUpserted).toBe(0);
    expect(res.itemsDeleted).toBe(0);
  });

  test("trashed file in files.list is skipped during init_list (L416 trashed guard)", async () => {
    // L416 init_list loop guards `f.trashed !== true`, so a trashed file in files.list is never indexed.
    // (upsertDriveFile's own L159 trashed arm is unreachable from this path — applyChange L207 short-circuits
    //  trashed changes before calling upsertDriveFile — so it is a D-candidate, not covered here.)
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        { id: "trashed-init", name: "deleted.txt", trashed: true },
        { id: "live-init", name: "live.txt" },
      ],
    });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    // trashed file skipped → only live-init upserted
    expect(res.itemsUpserted).toBe(1);
    const row = scene.fixture.db
      .query(
        "SELECT external_id FROM item WHERE service = 'google_drive' AND external_id = 'trashed-init'",
      )
      .get();
    expect(row).toBeNull();
  });

  test("file missing mimeType → defaults to '' (not folder) (L163)", async () => {
    // L163: f.mimeType ?? "" → "" → isFolder = false
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "no-mime", name: "file-no-mime.txt" }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ type: string }, []>(
        "SELECT type FROM item WHERE service = 'google_drive' AND external_id = 'no-mime'",
      )
      .get();
    expect(row?.type).toBe("file");
  });

  test("file missing modifiedTime → uses now as modifiedAt (L165)", async () => {
    // L165: f.modifiedTime === undefined → now used directly
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "no-modtime", name: "no-modtime.txt" }],
    });
    const before = Date.now();
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const after = Date.now();
    const row = scene.fixture.db
      .query<{ modified_at: number }, []>(
        "SELECT modified_at FROM item WHERE service = 'google_drive' AND external_id = 'no-modtime'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.modified_at).toBeGreaterThanOrEqual(before);
    expect(row?.modified_at).toBeLessThanOrEqual(after);
  });

  test("file with invalid modifiedTime string → falls back to now (L166 !Number.isFinite)", async () => {
    // L166: Number.isFinite(modifiedMs) = false (NaN from Date.parse("not-a-date")) → safeModified = now
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "bad-date", name: "bad-date.txt", modifiedTime: "not-a-date" }],
    });
    const before = Date.now();
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const after = Date.now();
    const row = scene.fixture.db
      .query<{ modified_at: number }, []>(
        "SELECT modified_at FROM item WHERE service = 'google_drive' AND external_id = 'bad-date'",
      )
      .get();
    expect(row).toBeDefined();
    expect(row?.modified_at).toBeGreaterThanOrEqual(before);
    expect(row?.modified_at).toBeLessThanOrEqual(after);
  });

  test("file with description set → description used as bodyPreview (L168 desc !== '' branch)", async () => {
    // L168: desc === "" ? name : desc → desc path
    const desc = "This is my file description";
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "with-desc", name: "file.txt", description: desc }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ body_preview: string }, []>(
        "SELECT body_preview FROM item WHERE service = 'google_drive' AND external_id = 'with-desc'",
      )
      .get();
    expect(row?.body_preview).toBe(desc);
  });

  test("file with description > 512 chars → bodyPreview truncated to 512 (L169)", async () => {
    // L169: previewBase.length > 512 → slice(0, 512)
    const longDesc = "x".repeat(600);
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [{ id: "long-desc", name: "file.txt", description: longDesc }],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ body_preview: string }, []>(
        "SELECT body_preview FROM item WHERE service = 'google_drive' AND external_id = 'long-desc'",
      )
      .get();
    expect(row?.body_preview).toHaveLength(512);
  });

  test("file webViewLink set → url and canonicalUrl populated", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        {
          id: "with-link",
          name: "file.txt",
          webViewLink: "https://drive.google.com/file/d/123/view",
        },
      ],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const row = scene.fixture.db
      .query<{ url: string }, []>(
        "SELECT url FROM item WHERE service = 'google_drive' AND external_id = 'with-link'",
      )
      .get();
    expect(row?.url).toBe("https://drive.google.com/file/d/123/view");
  });
});

describe("google-drive-sync — getStartPageToken missing token (L247)", () => {
  test("startPageToken response missing token field → throws (L247)", async () => {
    // L247: typeof t !== "string" || t === "" → throw "missing startPageToken"
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, {});
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null)).rejects.toThrow(
      /missing startPageToken/,
    );
  });

  test("startPageToken response has empty string token → throws (L247 t === '')", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "" });
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null)).rejects.toThrow(
      /missing startPageToken/,
    );
  });
});

describe("google-drive-sync — runDrivePhaseDelta page branches", () => {
  test("delta page with nextPageToken → hasMore=true with new delta cursor (L316)", async () => {
    // L316: next !== undefined && next !== "" → return hasMore=true with buildNextCursor(next)
    // (delta phase, different from drain to get independent test for L316 delta path)
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [],
      nextPageToken: "more-changes",
    });
    const cur = encodeCursor({ v: 1, phase: "delta", pageToken: "tok1", deltaPage: 0 });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    // buildNextCursor for delta: { v:1, phase:"delta", pageToken: next, deltaPage: currentDeltaPage }
    expect(decoded.phase).toBe("delta");
    expect(decoded.pageToken).toBe("more-changes");
    expect(decoded.deltaPage).toBe(1);
  });

  test("delta page finalizes with newStartPageToken (L316 else branch) → hasMore=false", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [],
      newStartPageToken: "final-tok",
    });
    const cur = encodeCursor({ v: 1, phase: "delta", pageToken: "tok2", docs: RELIST_DONE });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(false);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({
      v: 1,
      phase: "delta",
      pageToken: "final-tok",
      docs: RELIST_DONE,
    });
  });

  test("delta page missing newStartPageToken → throws (delta missingNewTokenMessage)", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, { changes: [] });
    const cur = encodeCursor({ v: 1, phase: "delta", pageToken: "tok3" });
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur)).rejects.toThrow(
      /missing newStartPageToken/,
    );
  });
});
