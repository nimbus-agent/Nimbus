import { describe, expect, test } from "bun:test";

import { resolveItemByUrl } from "../../../index/resolve-by-url.ts";
import { UnauthenticatedError } from "../../../sync/types.ts";
import { createGitlabSyncable } from "../../gitlab-sync.ts";
import {
  child,
  cursor,
  ENSURE_MCP,
  h,
  installStubbedFetch,
  json,
  metaOf,
  setup,
  status,
} from "./__fixtures__/review-pass-harness.ts";
import { decodeGitlabCursor } from "./cursor.ts";

/**
 * Events exactly as GitLab sends them (`GET /events`, checked against gitlab.com 2026-12-25): the project is
 * named only by `project_id`, and the author's name sits under `author`.
 */

installStubbedFetch();

const sync = (ctx: ReturnType<typeof setup>["ctx"], cur: string | null) =>
  createGitlabSyncable(ENSURE_MCP).sync(ctx, cur);

const event = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 1,
  project_id: 77,
  action_name: "opened",
  target_id: 900,
  target_iid: 7,
  target_type: "Issue",
  target_title: "Track this",
  created_at: "2026-11-05T10:00:00.000Z",
  author_id: 5,
  author_username: "dana",
  author: { id: 5, username: "dana", name: "Dana D" },
  imported: false,
  imported_from: "none",
  ...extra,
});

/** Answers the events feed with `events` and `GET /projects/:id` through `project`. */
function serve(
  events: unknown[],
  project: (id: string) => Response = () => json({ path_with_namespace: "g/sub/p" }),
): void {
  h.handler = (url) => {
    const path = new URL(url).pathname;
    if (path === "/api/v4/events") return json(events);
    const m = /^\/api\/v4\/projects\/(\d+)$/.exec(path);
    return m === null ? json([]) : project(m[1] ?? "");
  };
}

const callsTo = (re: RegExp): string[] => h.calls.map((c) => c.url).filter((u) => re.test(u));

describe("GitLab events in their real shape", () => {
  test("an issue and a merge request are indexed under their project's path, looked up once", async () => {
    const { db, ctx } = setup();
    serve([event(), event({ id: 2, target_type: "MergeRequest", target_iid: 8 })]);
    const r = await sync(ctx, cursor());
    expect(r.itemsUpserted).toBe(2);
    expect(child(db, "g/sub/p#7")?.type).toBe("issue");
    expect(metaOf(child(db, "g/sub/p!8"))).toMatchObject({
      repo: "g/sub/p",
      author_name: "Dana D",
    });
    expect(callsTo(/\/projects\/77$/)).toHaveLength(1);
  });

  test("both are found by the address a browser shows", async () => {
    const { db, ctx } = setup();
    serve([event(), event({ id: 2, target_type: "MergeRequest", target_iid: 8 })]);
    await sync(ctx, cursor());
    for (const page of ["issues/7", "merge_requests/8"]) {
      expect(resolveItemByUrl(db, `https://gitlab.com/g/sub/p/-/${page}`).found).toBe(true);
    }
  });

  test.each([403, 404])(
    "a project answering %i is skipped, and the others still arrive",
    async (code) => {
      const { db, ctx } = setup();
      serve([event({ project_id: 66 }), event({ id: 2, target_iid: 8 })], (id) =>
        id === "66" ? status(code) : json({ path_with_namespace: "g/sub/p" }),
      );
      const r = await sync(ctx, cursor());
      expect(r.itemsUpserted).toBe(1);
      expect(child(db, "g/sub/p#8")?.type).toBe("issue");
    },
  );

  test("a failing project lookup fails the sync, so the cursor cannot pass the event", async () => {
    const { ctx } = setup();
    serve([event()], () => status(500));
    await expect(sync(ctx, cursor())).rejects.toThrow("GitLab project 500");
  });

  test("a refused token is an authentication failure", async () => {
    const { ctx } = setup();
    h.handler = () => status(401);
    await expect(sync(ctx, cursor())).rejects.toBeInstanceOf(UnauthenticatedError);
  });
});

describe("GitLab issue state", () => {
  test.each([
    ["opened", "open"],
    ["closed", "closed"],
    ["reopened", "open"],
  ])("%s stores state %s", async (action, state) => {
    const { db, ctx } = setup();
    serve([event({ action_name: action })]);
    await sync(ctx, cursor());
    expect(metaOf(child(db, "g/sub/p#7"))["state"]).toBe(state);
  });

  test("an event that does not change the state keeps the stored one, and never guesses", async () => {
    const { db, ctx } = setup();
    serve([
      event({ action_name: "closed" }),
      event({ id: 2, action_name: "updated", created_at: "2026-11-05T11:00:00.000Z" }),
      event({ id: 3, action_name: "updated", target_iid: 8 }),
    ]);
    await sync(ctx, cursor());
    expect(metaOf(child(db, "g/sub/p#7"))["state"]).toBe("closed");
    expect(metaOf(child(db, "g/sub/p#8"))).not.toHaveProperty("state");
  });
});

describe("GitLab's day-wide `after` filter", () => {
  test("a later event of the cursor's own day is asked for and indexed; a seen one is not again", async () => {
    const { db, ctx } = setup();
    serve([
      event({ created_at: "2026-11-05T09:00:00.000Z" }),
      event({ id: 2, target_iid: 8, created_at: "2026-11-05T15:00:00.000Z" }),
    ]);
    const r = await sync(ctx, cursor({ after: "2026-11-05T09:00:00.000Z" }));
    expect(new URL(callsTo(/\/events\?/)[0] ?? "").searchParams.get("after")).toBe("2026-11-03");
    expect(r.itemsUpserted).toBe(1);
    expect(child(db, "g/sub/p#7")).toBeNull();
    expect(child(db, "g/sub/p#8")?.type).toBe("issue");
  });

  test("an empty page that names a next page is not the end", async () => {
    const { db, ctx } = setup();
    serve([]);
    const inner = h.handler;
    h.handler = (url) => {
      const u = new URL(url);
      if (u.pathname !== "/api/v4/events") return inner(url);
      return u.searchParams.get("page") === "1"
        ? json([], { "x-next-page": "2" })
        : json([event()]);
    };
    await sync(ctx, cursor());
    expect(child(db, "g/sub/p#7")?.type).toBe("issue");
  });
});

describe("GitLab events across syncs", () => {
  const T = (time: string): string => `2026-11-05T${time}.000Z`;

  test("a project path of more than 200 characters is a path", async () => {
    const { db, ctx } = setup();
    const path = `${"a".repeat(100)}/${"b".repeat(100)}/repo`;
    serve([event()], () => json({ path_with_namespace: path }));
    await sync(ctx, cursor());
    expect(child(db, `${path}#7`)?.type).toBe("issue");
  });

  test("an event that appears late is stored once; one already read is not read again", async () => {
    const { db, ctx } = setup();
    const first = event({ created_at: T("10:00:00") });
    serve([first]);
    const one = await sync(ctx, cursor());
    const late = event({ id: 2, target_iid: 8, created_at: T("09:59:58") });
    const sameTime = event({ id: 3, target_iid: 9, created_at: T("10:00:00") });
    const tooOld = event({ id: 4, target_iid: 10, created_at: T("09:49:00") });
    serve([tooOld, late, first, sameTime]);
    const two = await sync(ctx, one.cursor);
    expect(two.itemsUpserted).toBe(2);
    expect(child(db, "g/sub/p#8")?.type).toBe("issue");
    expect(child(db, "g/sub/p#9")?.type).toBe("issue");
    expect(child(db, "g/sub/p#10")).toBeNull();
    expect((await sync(ctx, two.cursor)).itemsUpserted).toBe(0);
  });

  test("times with different offsets are compared as times", async () => {
    const { ctx } = setup();
    serve([
      event({ created_at: "2026-11-05T12:00:00.000+02:00" }),
      event({ id: 2, target_iid: 8, created_at: T("11:00:00") }),
    ]);
    const r = await sync(ctx, cursor());
    expect(decodeGitlabCursor(r.cursor)?.after).toBe(T("11:00:00"));
  });

  test("a walk cut off by the page cap ends at the newest event, not where it began", async () => {
    const { ctx } = setup();
    // Seven pages of events, then an empty eighth that names a ninth, which is empty and last.
    h.handler = (url) => {
      const u = new URL(url);
      if (u.pathname === "/api/v4/projects/77") return json({ path_with_namespace: "g/sub/p" });
      if (u.pathname !== "/api/v4/events") return json([]);
      const page = Number(u.searchParams.get("page"));
      if (page > 8) return json([]);
      const items =
        page === 8 ? [] : [event({ id: page, target_iid: page, created_at: T(`1${page}:00:00`) })];
      return json(items, { "x-next-page": String(page + 1) });
    };
    const cut = await sync(ctx, cursor());
    expect(cut.hasMore).toBe(true);
    expect(decodeGitlabCursor(cut.cursor)).toMatchObject({
      after: "2026-11-01T00:00:00.000Z",
      page: 9,
      newest: T("17:00:00"),
    });
    const done = decodeGitlabCursor((await sync(ctx, cut.cursor)).cursor);
    expect(done).toMatchObject({ after: T("17:00:00"), page: 1 });
    expect(done?.newest).toBeUndefined();
  });

  test("an older event read again does not undo what the merge request itself said", async () => {
    const { db, ctx } = setup();
    ctx.upsertItem({
      service: "gitlab",
      type: "pr",
      externalId: "g/sub/p!7",
      title: "Renamed since",
      bodyPreview: "",
      modifiedAt: Date.parse(T("18:00:00")),
      metadata: { state: "merged", merged_at: Date.parse(T("18:00:00")) },
      syncedAt: 1,
    });
    serve([event({ target_type: "MergeRequest", created_at: T("10:00:00") })]);
    const r = await sync(ctx, cursor());
    expect(r.itemsUpserted).toBe(0);
    expect(metaOf(child(db, "g/sub/p!7"))["state"]).toBe("merged");
  });
});
