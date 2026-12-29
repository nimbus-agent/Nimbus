/**
 * The first listing over several pages, against a stand-in that does what Google does: it takes a page token only
 * together with the exact query it gave the token for, and answers 400 "Invalid Value" otherwise.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { SyncContext } from "../sync/types.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "./connector-sync-test-helpers.ts";
import {
  createGoogleDriveSyncable,
  decodeDriveSyncCursor,
  encodeDriveSyncCursor,
} from "./google-drive-sync.ts";

const PAGES = 3;
const realFetch = globalThis.fetch;
let db: Database;
let tokens: Map<string, { q: string; page: number }>;
let listed: (string | null)[];
let refuseAllTokens: boolean;

function answer(url: URL): Response {
  if (url.pathname.endsWith("/changes/startPageToken"))
    return Response.json({ startPageToken: "t0" });
  const q = url.searchParams.get("q") ?? "";
  const token = url.searchParams.get("pageToken");
  listed.push(token);
  const at = token === null ? { q, page: 1 } : tokens.get(token);
  if (at?.q !== q || (token !== null && refuseAllTokens)) {
    return Response.json({ error: { code: 400, message: "Invalid Value" } }, { status: 400 });
  }
  const files = [{ id: `f${at.page}`, name: `File ${at.page}`, mimeType: "image/png" }];
  if (at.page === PAGES) return Response.json({ files });
  const nextPageToken = `token-${tokens.size}`;
  tokens.set(nextPageToken, { q, page: at.page + 1 });
  return Response.json({ files, nextPageToken });
}

beforeEach(() => {
  db = createMemoryIndexDb();
  tokens = new Map();
  listed = [];
  refuseAllTokens = false;
  globalThis.fetch = (async (input: string | URL | Request) =>
    answer(new URL(input instanceof Request ? input.url : input))) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  db.close();
});

const drive = createGoogleDriveSyncable({ ensureGoogleDriveRunning: async () => {} });

async function sync(cursor: string | null): Promise<string> {
  const ctx: SyncContext = {
    ...syncTestContext(db, EMPTY_NIMBUS_VAULT, "google_drive"),
    accessToken: () => Promise.resolve("drive-token"),
  };
  await Bun.sleep(2); // the clock moves on between two pages
  return (await drive.sync(ctx, cursor)).cursor ?? "";
}

async function syncUntilListed(start: string | null): Promise<void> {
  let cursor = await sync(start);
  for (let i = 0; i < 6 && decodeDriveSyncCursor(cursor)?.phase === "init_list"; i += 1) {
    cursor = await sync(cursor);
  }
  expect(decodeDriveSyncCursor(cursor)).toEqual({ v: 1, phase: "drain", changePage: "t0" });
}

const indexed = () =>
  db
    .query("SELECT external_id FROM item WHERE service = 'google_drive' ORDER BY 1")
    .values()
    .flat();

describe("google-drive-sync — the first listing", () => {
  test("reads every page, each with the query its token belongs to", async () => {
    await syncUntilListed(null);
    expect(indexed()).toEqual(["f1", "f2", "f3"]);
    expect(listed).toHaveLength(PAGES);
  });

  test("an install stuck on its second page starts the listing again and finishes it", async () => {
    await syncUntilListed(
      encodeDriveSyncCursor({ v: 1, phase: "init_list", t0: "t0", listToken: "stuck" }),
    );
    expect(indexed()).toEqual(["f1", "f2", "f3"]);
    expect(listed[0]).toBeNull();
  });

  test("a token Google no longer takes sends the listing back to its first page", async () => {
    const second = await sync(null);
    tokens.clear();
    await syncUntilListed(second);
    expect(indexed()).toEqual(["f1", "f2", "f3"]);
  });

  test("but only once: when tokens go on being refused, the sync fails instead of going round", async () => {
    refuseAllTokens = true;
    const again = await sync(await sync(null));
    expect(decodeDriveSyncCursor(again)).toMatchObject({ phase: "init_list", restarted: true });
    await expect(sync(again)).rejects.toThrow("400");
  });

  test("a bare page token from the first versions starts the listing", async () => {
    await syncUntilListed("bare-token");
    expect(indexed()).toEqual(["f1", "f2", "f3"]);
  });
});
