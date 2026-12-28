import { describe, expect, test } from "bun:test";
import type { StandupRow } from "../standup-queries.ts";
import { groupReviews } from "./standup-reviews.ts";

const T = 1_800_000_000_000;

function review(id: string, atMs: number, over: Partial<StandupRow> = {}): StandupRow {
  return {
    id,
    service: "github",
    title: "Review on org/web#7",
    url: "https://github.com/org/web/pull/7#pullrequestreview-1",
    atMs,
    timeBasis: "event_column",
    ...over,
  };
}

describe("groupReviews", () => {
  test("lists a pull request once, with its newest review and their number", () => {
    const rows = [review("github:org/web#7#3", T), review("github:org/web#7#2", T - 5)];
    expect(groupReviews(rows)).toEqual([
      {
        key: "github:org/web#7",
        title: "org/web#7",
        url: "https://github.com/org/web/pull/7",
        atMs: T,
        reviews: 2,
      },
    ]);
  });

  test("keeps two services with the same pull request apart", () => {
    const rows = [review("github:org/web#7#1", T), review("gitea:org/web#7#1", T)];
    expect(groupReviews(rows).map((g) => g.key)).toEqual(["gitea:org/web#7", "github:org/web#7"]);
  });

  test("an id of another form stays an entry of its own, also when it equals a group's key", () => {
    const url = "https://example.test/a#b";
    const rows = [
      review("github:org/web#7#1", T),
      review("github:org/web#7", T - 1, { title: "Review on it", url }),
      review("plain", T - 2, { title: "Other", url: null }),
    ];
    expect(groupReviews(rows).map(({ title, url: u, reviews }) => [title, u, reviews])).toEqual([
      ["org/web#7", "https://github.com/org/web/pull/7", 1],
      ["Review on it", url, 1],
      ["Other", null, 1],
    ]);
  });

  test("takes the address of an older review when the newest has none", () => {
    const rows = [
      review("github:org/web#7#3", T, { url: null }),
      review("github:org/web#7#2", T - 1),
    ];
    expect(groupReviews(rows)[0]?.url).toBe("https://github.com/org/web/pull/7");
  });

  test("orders by the newest review, then by key, whatever order equal times come in", () => {
    const a = review("github:org/a#1#1", T);
    const b = review("github:org/b#1#1", T);
    const newer = review("github:org/z#1#1", T + 1);
    const keys = ["github:org/z#1", "github:org/a#1", "github:org/b#1"];
    expect(groupReviews([newer, a, b]).map((g) => g.key)).toEqual(keys);
    expect(groupReviews([newer, b, a]).map((g) => g.key)).toEqual(keys);
  });
});
