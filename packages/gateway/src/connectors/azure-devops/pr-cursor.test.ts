import { describe, expect, test } from "bun:test";
import { freshProjectBuilds } from "./build-cursor.ts";
import { decodeCursor, encodeCursor, freshCursor } from "./cursor.ts";
import { decodeProjectPrs, decodePrs, freshProjectPrs, giveUpPlace } from "./pr-cursor.ts";

const place = {
  step: "completed",
  skip: 100,
  from: 5,
  to: 9,
  seenOpen: [3],
  missing: [4],
} as const;
const decoded = (raw: unknown) => decodeProjectPrs(raw, () => undefined);

describe("what is kept between runs about pull requests", () => {
  test("comes back as it was written", () => {
    const state = freshCursor("me@acme", 1);
    state.prs = { floor: 7, refused: true, openCount: 12, openFull: true, openCapped: true };
    state.unfinished = ["pull_requests"];
    const prs = { done: true, readAt: 9, trouble: "failed" as const, open: [1, 2] };
    state.projects = [
      {
        id: "p",
        name: "P",
        done: true,
        prs: { ...prs, place: { ...place, seenOpen: [3], missing: [4] } },
        builds: freshProjectBuilds(),
      },
    ];
    const back = decodeCursor(encodeCursor(state));
    expect(back?.prs).toEqual(state.prs);
    expect(back?.unfinished).toEqual(["pull_requests"]);
    expect(back?.projects[0]?.prs).toEqual(state.projects[0]?.prs as never);
  });

  test.each([
    [undefined, 5],
    [null, 5],
    ["x", 5],
    [{}, null],
    [{ open: "x", place: 3 }, null],
  ])("%p, as before pull requests were read, is nothing read yet", (raw, floor) => {
    expect(decoded(raw)).toEqual(freshProjectPrs());
    expect(decodePrs(raw, 5)).toEqual({
      floor,
      refused: false,
      openCount: 0,
      openFull: false,
      openCapped: false,
    });
  });

  test.each([
    ["an unknown step", { ...place, step: "elsewhere" }],
    ["no beginning", { step: "active" }],
  ])("a place with %s is not one", (_name, mark) => {
    expect(decoded({ place: mark }).place).toBeUndefined();
  });

  test("what a place leaves out begins at nothing, and what is no number is dropped", () => {
    expect(decoded({ open: [1, "2", 3.5], place: { step: "active", from: 5 } })).toEqual({
      ...freshProjectPrs(),
      open: [1],
      place: { step: "active", from: 5, skip: 0, seenOpen: [], missing: [] },
    });
  });

  test("a place that is given up leaves what it found open, once", () => {
    const prs = { done: false, open: [1, 3], place: { ...place, seenOpen: [3, 5], missing: [1] } };
    giveUpPlace(prs);
    expect(prs).toEqual({ done: false, open: [1, 3, 5], place: undefined as never });
    giveUpPlace(prs);
    expect(prs.open).toEqual([1, 3, 5]);
  });
});
