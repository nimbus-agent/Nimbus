import { describe, expect, test } from "bun:test";

import { createGitlabSyncable } from "../../gitlab-sync.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  metaOf,
  mrHit,
  route,
  setup,
  status,
  withCursor,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeGitlabCursor } from "./cursor.ts";

/** A merge request that left the owner's open list: merged or closed, often by somebody else. */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createGitlabSyncable(ENSURE_MCP).sync(ctx, cur);
const isRead = (url: string): boolean => /\/projects\/g%2Fp\/merge_requests\/9$/.test(url);

/** Syncs once with !9 open, then again with an empty list, `answer` serving the single read of !9. */
async function leaveTheList(answer: () => Response, storedUrl?: string) {
  const s = setup();
  route([mrHit(9)]);
  const first = await sync(s.ctx, cursor());
  expect(metaOf(child(s.db, "g/p!9"))["state"]).toBe("open");
  if (storedUrl !== undefined) {
    s.db.run("UPDATE item SET canonical_url = ? WHERE external_id = 'g/p!9'", [storedUrl]);
  }
  route([]);
  const inner = h.handler;
  h.handler = (url) => (isRead(url) ? answer() : inner(url));
  h.calls = [];
  const second = await sync(s.ctx, withCursor(first.cursor, { reviewsAt: 1 }));
  return { ...s, second, reads: () => h.calls.filter((c) => isRead(c.url)).length };
}

describe("the GitLab review pass: a merge request that left the open list", () => {
  test("is read once and stored as merged, then left alone", async () => {
    const r = await leaveTheList(() =>
      json({ ...mrHit(9), state: "merged", merged_at: "2026-11-06T00:00:00Z" }),
    );
    expect(metaOf(child(r.db, "g/p!9"))).toMatchObject({
      state: "merged",
      merged_at: Date.parse("2026-11-06T00:00:00Z"),
    });
    expect(r.second.itemsUpserted).toBe(1);
    expect(decodeGitlabCursor(r.second.cursor)?.openMrs).toEqual([]);
    await sync(r.ctx, withCursor(r.second.cursor, { reviewsAt: 1 }));
    expect(r.reads()).toBe(1);
  });

  test("is let go when the server no longer has it; its row stands", async () => {
    const r = await leaveTheList(() => status(404));
    expect(child(r.db, "g/p!9")?.type).toBe("pr");
    expect(r.second.itemsUpserted).toBe(0);
    expect(decodeGitlabCursor(r.second.cursor)?.openMrs).toEqual([]);
  });

  test("keeps the address it is found by when its project was renamed", async () => {
    const stored = "https://git.example/g/p/-/merge_requests/9";
    const r = await leaveTheList(
      () => json({ ...mrHit(9, undefined, "g/renamed"), state: "closed" }),
      stored,
    );
    const row = child(r.db, "g/p!9");
    expect(metaOf(row)["state"]).toBe("closed");
    expect(row?.resolve_key).toBe(stored);
  });

  test("waits in the cursor however many wait, the longest waiting first", () => {
    const waiting = Array.from({ length: 60 }, (_, i) => ["g/p", i + 1, 1, null]);
    const back = decodeGitlabCursor(cursor({ openMrs: waiting }))?.openMrs;
    expect(back?.map((m) => m.iid)).toEqual(waiting.map(([, iid]) => Number(iid)));
  });

  test("is tried again after a server error", async () => {
    const r = await leaveTheList(() => status(500));
    expect(decodeGitlabCursor(r.second.cursor)?.openMrs?.map((m) => m.iid)).toEqual([9]);
    await sync(r.ctx, withCursor(r.second.cursor, { reviewsAt: 1 }));
    expect(r.reads()).toBe(2);
  });

  test("a listed row that was left as it is does not count as written", async () => {
    const s = setup();
    route([mrHit(9)]);
    const first = await sync(s.ctx, cursor());
    expect(first.itemsUpserted).toBe(1);
    route([{ ...mrHit(9), web_url: "https://elsewhere.example/9" }]);
    const again = await sync(s.ctx, withCursor(first.cursor, { reviewsAt: 1 }));
    expect(again.itemsUpserted).toBe(0);
  });
});
