import { describe, expect, test } from "bun:test";

import { encodeNimbusJsonCursor } from "../../nimbus-json-cursor.ts";
import { decodeGitlabCursor } from "./cursor.ts";

const stored = (extra: Record<string, unknown>) =>
  decodeGitlabCursor(
    encodeNimbusJsonCursor("nimbus-glab1:", {
      v: 3,
      after: "2026-01-01T00:00:00Z",
      page: 1,
      pipelines: {},
      ...extra,
    }),
  );

describe("a damaged GitLab cursor", () => {
  test("merge requests that could not name a request are dropped, the rest kept", () => {
    const openMrs = stored({
      openMrs: [
        "not a tuple",
        ["..", 1, 5, null],
        ["g/p?x=1", 1, 5, null],
        [7, 1, 5, null],
        ["g/p", 0, 5, null],
        ["g/p", 1.5, 5, null],
        ["g/p", "2", 5, null],
        ["g/p", 3, "yesterday", null],
        ["g/p", 4, 5, "never"],
      ],
    })?.openMrs;
    expect(openMrs).toEqual([{ path: "g/p", iid: 4, updatedAtMs: 5, fetchedAtMs: null }]);
  });

  test("unreadable pipeline places and seen events are dropped, not carried", () => {
    const c = stored({
      page: -2,
      pipelines: { "g/p": 12.9, "g/q": "12" },
      seen: [[1, 100], [2, "x"], "junk"],
    });
    expect(c?.page).toBe(1);
    expect(c?.pipelines).toEqual({ "g/p": 12 });
    expect(c?.seen).toEqual(new Map([[1, 100]]));
  });
});
