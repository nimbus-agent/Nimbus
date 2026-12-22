import { describe, expect, test } from "bun:test";
import { bitbucketDiffstatHasMore, prDiffstatUrl } from "./bitbucket-sync.ts";

describe("Bitbucket diffstat paging", () => {
  test("only a non-empty `next` string announces another page", () => {
    expect(bitbucketDiffstatHasMore({ next: "https://api.bitbucket.org/2.0/x?page=2" })).toBe(true);
    for (const payload of [{ next: "" }, { next: 2 }, { next: null }, {}, null, "next", []]) {
      expect(bitbucketDiffstatHasMore(payload), JSON.stringify(payload)).toBe(false);
    }
  });

  test("the URL encodes the workspace and the rest of the repository path as two segments", () => {
    expect(prDiffstatUrl("ws/my repo", 7, 2)).toBe(
      "https://api.bitbucket.org/2.0/repositories/ws/my%20repo/pullrequests/7/diffstat?pagelen=100&page=2",
    );
    expect(prDiffstatUrl("ws/a/b", 1, 1)).toContain("/repositories/ws/a%2Fb/pullrequests/1/");
    expect(prDiffstatUrl("lonely", 1, 1)).toContain("/repositories/lonely//pullrequests/1/");
  });
});
