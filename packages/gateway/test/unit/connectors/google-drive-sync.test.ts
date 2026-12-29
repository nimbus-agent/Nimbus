import { describe, expect, test } from "bun:test";

const scene = setupGoogleDriveSyncTests();
const { tokenState, driveCtx } = scene;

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

const START_TOKEN_PREFIX = "https://www.googleapis.com/drive/v3/changes/startPageToken?";
const CHANGES_LIST_PREFIX = "https://www.googleapis.com/drive/v3/changes?";

describe("google-drive-sync — credential short-circuits", () => {
  test("token getter throws → sync() rejects, no fetches", async () => {
    tokenState.throwNext = true;
    const syncable = createGoogleDriveSyncable(ENSURE_MCP);
    await expect(syncable.sync(driveCtx(), null)).rejects.toThrow(/refresh failed/);
    expect(scene.fixture.fetchMock.calls).toHaveLength(0);
  });

  test("token getter returns empty string → request fires with empty Bearer (no short-circuit)", async () => {
    tokenState.value = "";
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
    const syncable = createGoogleDriveSyncable(ENSURE_MCP);
    await syncable.sync(driveCtx(), null);
    expect(scene.fixture.fetchMock.calls).toHaveLength(2);
    expect(scene.fixture.fetchMock.calls[0]?.headers["authorization"]).toBe("Bearer");
  });
});

function stageLegacyFlowEmpty(): void {
  scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t-fresh" });
  scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
}
function stageNullCursorFlowEmpty(): void {
  scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
  scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
}

describe("google-drive-sync — cursor decode", () => {
  test("null cursor → initial flow: fetches startPageToken + files.list, transitions to drain", async () => {
    stageNullCursorFlowEmpty();
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    expect(res.hasMore).toBe(true);
    expect(res.cursor).not.toBeNull();
    const decoded = JSON.parse(
      Buffer.from((res.cursor ?? "").slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({ v: 1, phase: "drain", changePage: "t0" });
  });

  test("empty string cursor → same as null cursor (initial flow)", async () => {
    stageNullCursorFlowEmpty();
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), "");
    expect(res.hasMore).toBe(true);
    expect(scene.fixture.fetchMock.calls).toHaveLength(2);
    expect(scene.fixture.fetchMock.calls[0]?.url).toMatch(START_TOKEN_RE);
    expect(scene.fixture.fetchMock.calls[1]?.url).toMatch(FILES_LIST_RE);
  });

  test("wrong-prefix cursor → a bare page token of the first versions: the listing starts again", async () => {
    stageLegacyFlowEmpty();
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), "legacyOpaqueToken");
    expect(res.hasMore).toBe(true);
    const filesCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(FILES_LIST_PREFIX),
    );
    expect(filesCalls).toHaveLength(1);
    // Google takes a token only with the query it was given for, and this one's is not known.
    expect(filesCalls[0]?.url).not.toContain("pageToken=");
  });

  test("non-base64 prefixed cursor → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), `${CURSOR_PREFIX}!!!not-base64!!!`),
    ).rejects.toThrow(/corrupt cursor/);
    expect(scene.fixture.fetchMock.calls).toHaveLength(0);
  });

  test("prefixed cursor decoding to array → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), encodeCursor([1, 2, 3])),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("init_list cursor with missing t0 → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 1, phase: "init_list", listToken: "abc" }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("drain cursor with missing changePage → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 1, phase: "drain" }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("delta cursor with missing pageToken → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 1, phase: "delta" }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });

  test("prefixed cursor with unknown phase → throws 'corrupt cursor'", async () => {
    await expect(
      createGoogleDriveSyncable(ENSURE_MCP).sync(
        driveCtx(),
        encodeCursor({ v: 1, phase: "other", t0: "x" }),
      ),
    ).rejects.toThrow(/corrupt cursor/);
  });
});

describe("google-drive-sync — HTTP request paths", () => {
  test("sends Authorization: Bearer <token> header on startPageToken", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const startCall = scene.fixture.fetchMock.calls.find((c) =>
      c.url.startsWith(START_TOKEN_PREFIX),
    );
    expect(startCall).toBeDefined();
    expect(startCall?.headers["authorization"]).toBe("Bearer google-drive-stub-token");
  });

  test("sends Bearer header on files.list and includes q + pageSize=100 + fields", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const filesCall = scene.fixture.fetchMock.calls.find((c) =>
      c.url.startsWith(FILES_LIST_PREFIX),
    );
    expect(filesCall).toBeDefined();
    expect(filesCall?.headers["authorization"]).toBe("Bearer google-drive-stub-token");
    const url = filesCall?.url ?? "";
    expect(url).toContain("pageSize=100");
    expect(url).toContain("fields=");
    expect(url).toContain("q=");
    expect(url).toContain("trashed");
    expect(url).toContain("modifiedTime");
  });

  test("sends Bearer header on changes.list and includes pageSize=100 + pageToken + fields", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [],
      newStartPageToken: "next-delta",
    });
    const drainCursor = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), drainCursor);
    const changesCall = scene.fixture.fetchMock.calls.find((c) =>
      c.url.startsWith(CHANGES_LIST_PREFIX),
    );
    expect(changesCall).toBeDefined();
    expect(changesCall?.headers["authorization"]).toBe("Bearer google-drive-stub-token");
    const url = changesCall?.url ?? "";
    expect(url).toContain("pageSize=100");
    expect(url).toContain("pageToken=tokABC");
    expect(url).toContain("fields=");
    expect(url).toContain("removed");
    expect(url).toContain("fileId");
  });

  test("non-200 response → throws (Google error message surfaced)", async () => {
    scene.fixture.fetchMock.respond(
      "GET",
      START_TOKEN_RE,
      { error: { code: 400, message: "Bad request foo" } },
      { status: 400 },
    );
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null)).rejects.toThrow(
      /Bad request foo/,
    );
  });
});

describe("google-drive-sync — indexing skip paths", () => {
  test("file with missing id is skipped (no upsert)", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        { name: "no-id.txt", mimeType: "text/plain" }, // missing id → skipped
        { id: "kept-1", name: "kept.txt", mimeType: "text/plain" }, // valid
      ],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const rows = scene.fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'google_drive'",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.external_id).toBe("kept-1");
  });

  test("file with missing name is skipped (no upsert)", async () => {
    scene.fixture.fetchMock.respond("GET", START_TOKEN_RE, { startPageToken: "t0" });
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        { id: "no-name", mimeType: "text/plain" }, // missing name → skipped
        { id: "kept-2", name: "kept.txt", mimeType: "text/plain" }, // valid
      ],
    });
    await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), null);
    const rows = scene.fixture.db
      .query<{ external_id: string }, []>(
        "SELECT external_id FROM item WHERE service = 'google_drive'",
      )
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.external_id).toBe("kept-2");
  });

  test("trashed file via changes.list → delete branch fires", async () => {
    scene.fixture.db.run(
      `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url, modified_at, author_id, metadata, synced_at, pinned)
       VALUES (?, 'google_drive', 'file', 'gone-1', 'x', 'x', null, null, 1, null, '{}', 1, 0)`,
      [itemPrimaryKey("google_drive", "gone-1")],
    );
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ removed: true, fileId: "gone-1" }],
      newStartPageToken: "next-delta",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsDeleted).toBe(1);
    const row = scene.fixture.db
      .query("SELECT id FROM item WHERE id = ?")
      .get(itemPrimaryKey("google_drive", "gone-1"));
    expect(row).toBeNull();
  });

  test("changes.list removed change with no fileId is skipped", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [{ removed: true }],
      newStartPageToken: "next-delta",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.itemsDeleted).toBe(0);
  });
});

describe("google-drive-sync — phase machine: init_list", () => {
  test("init_list cursor with listToken refetches files.list, no startPageToken call", async () => {
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, { files: [] });
    const cur = encodeCursor({
      v: 1,
      phase: "init_list",
      t0: "tokA",
      listToken: "page2",
      since: "2026-12-01T00:00:00.000Z",
    });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    expect(
      scene.fixture.fetchMock.calls.filter((c) => c.url.startsWith(START_TOKEN_PREFIX)),
    ).toHaveLength(0);
    const filesCalls = scene.fixture.fetchMock.calls.filter((c) =>
      c.url.startsWith(FILES_LIST_PREFIX),
    );
    expect(filesCalls).toHaveLength(1);
    expect(filesCalls[0]?.url).toContain("pageToken=page2");
  });

  test("init_list page with nextPageToken → cursor preserves listToken (still in init_list)", async () => {
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [],
      nextPageToken: "page3",
    });
    const cur = encodeCursor({
      v: 1,
      phase: "init_list",
      t0: "tokA",
      listToken: "page2",
      since: "2026-12-01T00:00:00.000Z",
    });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    expect(res.cursor).not.toBeNull();
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({
      v: 1,
      phase: "init_list",
      t0: "tokA",
      listToken: "page3",
      since: "2026-12-01T00:00:00.000Z",
    });
  });

  test("init_list final page (no nextPageToken) → transitions to drain phase with t0 captured", async () => {
    scene.fixture.fetchMock.respond("GET", FILES_LIST_RE, {
      files: [
        {
          id: "final-1",
          name: "final.txt",
          mimeType: "application/vnd.google-apps.folder",
        },
      ],
    });
    const cur = encodeCursor({
      v: 1,
      phase: "init_list",
      t0: "tokFinal",
      listToken: "lastPage",
      since: "2026-12-01T00:00:00.000Z",
    });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({ v: 1, phase: "drain", changePage: "tokFinal" });
    const row = scene.fixture.db
      .query<{ type: string }, []>(
        "SELECT type FROM item WHERE service = 'google_drive' AND external_id = 'final-1'",
      )
      .get();
    expect(row?.type).toBe("folder");
  });
});

describe("google-drive-sync — phase machine: drain", () => {
  test("drain page with nextPageToken → cursor still in drain phase", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [],
      nextPageToken: "drain-page-2",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({ v: 1, phase: "drain", changePage: "drain-page-2" });
  });

  test("drain page with newStartPageToken (no nextPageToken) → transitions to delta phase", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [
        {
          file: {
            id: "drained-1",
            name: "drained.txt",
            mimeType: "text/plain",
          },
        },
      ],
      newStartPageToken: "next-delta",
    });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(false);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({ v: 1, phase: "delta", pageToken: "next-delta" });
    const row = scene.fixture.db
      .query<{ type: string }, []>(
        "SELECT type FROM item WHERE service = 'google_drive' AND external_id = 'drained-1'",
      )
      .get();
    expect(row?.type).toBe("file");
  });

  test("drain page with neither nextPageToken nor newStartPageToken → throws", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, { changes: [] });
    const cur = encodeCursor({ v: 1, phase: "drain", changePage: "tokABC" });
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur)).rejects.toThrow(
      /missing newStartPageToken after drain/,
    );
  });
});

describe("google-drive-sync — phase machine: delta", () => {
  test("delta page with nextPageToken → cursor preserves pageToken and increments deltaPage", async () => {
    scene.fixture.fetchMock.respond("GET", CHANGES_LIST_RE, {
      changes: [],
      nextPageToken: "delta-page-2",
    });
    const cur = encodeCursor({ v: 1, phase: "delta", pageToken: "d1", docs: RELIST_DONE });
    const res = await createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur);
    expect(res.hasMore).toBe(true);
    if (res.cursor === null) {
      throw new Error("cursor null");
    }
    const decoded = JSON.parse(
      Buffer.from(res.cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"),
    );
    expect(decoded).toEqual({
      v: 1,
      phase: "delta",
      pageToken: "delta-page-2",
      deltaPage: 1,
      docs: RELIST_DONE,
    });
  });

  test("DELTA_PAGE_LIMIT exceeded (deltaPage >= 10_000) → throws to prevent infinite loop", async () => {
    const cur = encodeCursor({ v: 1, phase: "delta", pageToken: "x", deltaPage: 10_000 });
    await expect(createGoogleDriveSyncable(ENSURE_MCP).sync(driveCtx(), cur)).rejects.toThrow(
      /exceeded page limit/,
    );
    expect(scene.fixture.fetchMock.calls).toHaveLength(0);
  });
});
