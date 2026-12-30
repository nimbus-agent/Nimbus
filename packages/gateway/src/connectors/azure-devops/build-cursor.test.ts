import { describe, expect, test } from "bun:test";
import {
  buildReport,
  decodeBuilds,
  decodeProjectBuilds,
  freshBuilds,
  freshProjectBuilds,
} from "./build-cursor.ts";
import { decodeCursor, encodeCursor, freshCursor } from "./cursor.ts";
import { freshProjectPrs } from "./pr-cursor.ts";

const decoded = (raw: unknown) => decodeProjectBuilds(raw, () => undefined);

describe("what is kept between runs about builds", () => {
  test("comes back as it was written", () => {
    const state = freshCursor("me@acme", 1, 7);
    expect(state.builds.floor).toBe(7);
    state.builds = { floor: 7, refused: true, runningFull: true, runningCapped: true };
    state.unfinished = ["builds"];
    const place = {
      step: "unfinished" as const,
      from: 5,
      token: "2026-12-30T10:00:00Z",
      latest: 9,
      seen: [3, 4],
      questions: 2,
    };
    const builds = { done: true, readAt: 9, trouble: "failed" as const, place };
    state.projects = [{ id: "p", name: "P", done: true, prs: freshProjectPrs(), builds }];
    const back = decodeCursor(encodeCursor(state));
    expect(back?.builds).toEqual(state.builds);
    expect(back?.unfinished).toEqual(["builds"]);
    expect(back?.projects[0]?.builds).toEqual(builds);
  });

  test.each([[undefined], [null], ["x"], [{}], [{ place: 3 }]])(
    "%p, as before builds were read, is nothing read yet",
    (raw) => {
      expect(decoded(raw)).toEqual(freshProjectBuilds());
      expect(decodeBuilds(raw)).toEqual(freshBuilds(null));
    },
  );

  test.each([
    ["an unknown step", { step: "elsewhere", from: 5 }],
    ["no beginning", { step: "finished" }],
  ])("a place with %s is not one", (_name, place) => {
    expect(decoded({ place }).place).toBeUndefined();
  });

  test("what a place leaves out begins at nothing", () => {
    expect(decoded({ place: { step: "running", from: 5, token: 3 } }).place).toEqual({
      step: "running",
      from: 5,
      seen: [],
      questions: 0,
    });
  });

  test("the report names the projects by what is missing", () => {
    const projects = [
      { name: "A", builds: { done: true, readAt: 1 } },
      { name: "B", builds: { done: true, trouble: "failed" as const } },
      { name: "C", builds: { done: true, trouble: "not_allowed" as const, readAt: 1 } },
      { name: "D", builds: freshProjectBuilds() },
    ];
    expect(buildReport({ ...freshBuilds(null), runningCapped: true }, projects)).toEqual({
      refused: false,
      runningCapped: true,
      notAllowed: ["C"],
      failed: ["B"],
      unread: ["D"],
    });
  });
});
