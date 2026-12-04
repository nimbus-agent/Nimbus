import { describe, expect, test } from "bun:test";

import { resolveItemByUrl } from "../../../index/resolve-by-url.ts";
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
  note,
  reviewCalls,
  route,
  setup,
} from "./__fixtures__/review-pass-harness.ts";
import { upsertFromMergeRequestEvent } from "./events.ts";

/**
 * The GitLab review pass's malformed-payload, ordering and paging edges (Phase 8.5 slice 3), split from
 * `review-pass.test.ts` and `review-pass-budget.test.ts`.
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createGitlabSyncable(ENSURE_MCP).sync(ctx, cur);

const iidOf = (url: string): number => Number(/merge_requests\/(\d+)/.exec(url)?.[1]);
const visited = (): number[] => [...new Set(reviewCalls().map((c) => iidOf(c.url)))];

describe("the GitLab review pass: the open-MR list", () => {
  test("an entry that is not an object, lacks references or an iid, or whose reference disagrees is dropped", async () => {
    const { db, ctx } = setup();
    const noRefs = { ...mrHit(1) } as Record<string, unknown>;
    delete noRefs["references"];
    const noFull = { ...mrHit(2), references: {} };
    const noBang = { ...mrHit(3), references: { full: "g/p" } };
    const mismatch = { ...mrHit(4), references: { full: "g/p!99" } };
    const badPath = { ...mrHit(5), references: { full: "g/p q!5" } };
    const noIid = { ...mrHit(6), iid: undefined, references: { full: "g/p!6" } };
    route([
      "just a string",
      null,
      noRefs,
      noFull,
      noBang,
      mismatch,
      badPath,
      noIid,
      mrHit(7),
    ] as Array<Record<string, unknown>>);
    await sync(ctx, cursor());
    for (const dropped of [1, 2, 3, 4, 5, 6, 99]) {
      expect(child(db, `g/p!${String(dropped)}`)).toBeNull();
    }
    expect(child(db, "g/p!7")?.type).toBe("pr");
    expect(visited()).toEqual([7]);
  });

  test("a missing updated_at sorts last; equal times order by path, then iid", async () => {
    const { ctx } = setup();
    const t = "2026-11-02T00:00:00Z";
    const undated = { ...mrHit(4, t, "g/p") } as Record<string, unknown>;
    delete undated["updated_at"];
    route([
      undated,
      mrHit(8, t, "g/zeta"),
      mrHit(9, t, "g/alpha"),
      mrHit(3, t, "g/alpha"),
      mrHit(7, t, "g/alpha"),
    ]);
    await sync(ctx, cursor());
    expect(visited()).toEqual([3, 7, 9, 8, 4]);
  });

  test("an entry without title, state, author or updated_at is upserted as opened, dated by created_at", async () => {
    const { db, ctx } = setup();
    const bare = {
      iid: 12,
      created_at: "2026-11-01T00:00:00Z",
      references: { full: "g/p!12" },
    };
    route([bare]);
    await sync(ctx, cursor());
    const row = child(db, "g/p!12");
    expect(row?.type).toBe("pr");
    expect(metaOf(row)).toMatchObject({
      action: "opened",
      opened_at_ms: Date.parse("2026-11-01T00:00:00Z"),
    });
  });
});

describe("the GitLab review pass: the stored browser URL", () => {
  const BROWSER = "https://gitlab.com/g/p/-/merge_requests/9";
  const canonicalOf = (db: ReturnType<typeof setup>["db"]): unknown =>
    (
      db
        .query("SELECT canonical_url FROM item WHERE service = 'gitlab' AND external_id = 'g/p!9'")
        .get() as { canonical_url: unknown } | null
    )?.canonical_url;

  test.each([
    ["with web_url", mrHit(9)],
    ["without web_url", { ...mrHit(9), web_url: undefined }],
    ["with a non-string web_url", { ...mrHit(9), web_url: 42 }],
    [
      "with a web_url that is not its own browser URL",
      { ...mrHit(9), web_url: "https://evil.example/x" },
    ],
  ])(
    "a stored MR re-listed %s keeps its canonical URL and resolves by its browser URL",
    async (_n, hit) => {
      const { db, ctx } = setup();
      // A fetch-by-URL wrote the row under the browser URL (`gitlab-sync.ts` `fetchOne` passes `webUrl`).
      upsertFromMergeRequestEvent({
        ctx,
        pathWithNamespace: "g/p",
        iid: 9,
        title: "mr 9",
        actionName: "opened",
        createdAt: "2026-11-01T00:00:00Z",
        now: Date.now(),
        webOrigin: "https://gitlab.com",
        authorUsername: undefined,
        authorName: undefined,
        webUrl: BROWSER,
      });
      expect(canonicalOf(db)).toBe(BROWSER);
      route([hit as Record<string, unknown>]);
      await sync(ctx, cursor());
      expect(visited()).toEqual([9]);
      expect(canonicalOf(db)).toBe(BROWSER);
      const found = resolveItemByUrl(db, BROWSER);
      expect(found.found ? found.item.id : null).toBe(child(db, "g/p!9")?.id ?? "missing");
    },
  );

  test("a re-list with its own web_url refreshes the stored row", async () => {
    const { db, ctx } = setup();
    route([{ ...mrHit(9), title: "renamed" }]);
    await sync(ctx, cursor());
    expect(canonicalOf(db)).toBe(BROWSER);
    expect(
      db.query("SELECT title FROM item WHERE service = 'gitlab' AND external_id = 'g/p!9'").get(),
    ).toEqual({ title: "renamed" });
  });

  test("a new MR listed without web_url is still written, under the constructed URL", async () => {
    const { db, ctx } = setup();
    route([{ ...mrHit(9), web_url: undefined }]);
    await sync(ctx, cursor());
    expect(canonicalOf(db)).toBe("https://gitlab.com/g%2Fp/-/merge_requests/9");
  });
});

describe("the GitLab review pass: paging", () => {
  const reviewersFor = (hits: number[]) => (n: number) => (hits.includes(n) ? json([]) : json([]));

  test("with no Link header, x-next-page names the next page of the same endpoint", async () => {
    const { db, ctx } = setup();
    route([mrHit(9)], {
      reviewers: reviewersFor([9]),
      discussions: (_n, url) =>
        new URL(url).searchParams.get("page") === "2"
          ? json([{ id: "d2", notes: [note(22)] }])
          : json([{ id: "d1", notes: [note(11)] }], { "x-next-page": "2" }),
    });
    await sync(ctx, cursor());
    const pages = h.calls
      .filter((c) => /\/discussions/.test(c.url))
      .map((c) => new URL(c.url).searchParams.get("page"));
    expect(pages).toEqual([null, "2"]);
    expect(child(db, "g/p!9#comment-11")).not.toBeNull();
    expect(child(db, "g/p!9#comment-22")).not.toBeNull();
  });

  test.each([
    ["an empty x-next-page (the last page)", ""],
    ["a non-numeric x-next-page", "two"],
  ])("%s ends the paging", async (_name, value) => {
    const { ctx } = setup();
    route([mrHit(9)], {
      discussions: () => json([{ id: "d1", notes: [note(11)] }], { "x-next-page": value }),
    });
    await sync(ctx, cursor());
    expect(h.calls.filter((c) => /\/discussions/.test(c.url))).toHaveLength(1);
  });
});
