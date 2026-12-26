/** monday.com sync: what it does when monday asks for less, hides a board, or a place is lost. */

import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../sync/types.ts";
import { decodeCursor, encodeCursor, freshCursor } from "./monday-sync/cursor.ts";
import {
  board,
  type Call,
  DAY_START,
  type FakeItem,
  FakeMonday,
  item,
  mondayHarness,
} from "./testing/monday-sync.test-helpers.ts";

const RECENT = DAY_START - 60_000;
const UNEXPECTED = "monday.com boards and items: the answer had an unexpected shape";
const TOO_COMPLEX = { body: { errors: [{ message: "Query has a max complexity of 5000000" }] } };

const many = (count: number): FakeItem[] =>
  Array.from({ length: count }, (_, n) => item(`i${String(n)}`, RECENT - n * 1000));

/** Refuses every call `when` picks as too complex. */
function refuse(fake: FakeMonday, when: (call: Call) => boolean): void {
  const original = fake.fetch;
  Object.assign(fake, {
    fetch: async (url: string, init?: RequestInit) => {
      const call = JSON.parse(String(init?.body)) as Call;
      if (when(call)) fake.failures.push(TOO_COMPLEX);
      return await original(url, init);
    },
  });
}

const limitOf = (call: Call): number => Number(call.variables["limit"]);
const isBoardList = (call: Call): boolean => "page" in call.variables;
const isNextPage = (call: Call): boolean => "cursor" in call.variables;

describe("monday sync: asking for less", () => {
  test("a board list refused as too complex is read again in smaller pages", async () => {
    const fake = new FakeMonday(
      Array.from({ length: 60 }, (_, n) => board(String(n + 1), [item(`i${String(n)}`, RECENT)])),
    );
    refuse(fake, (c) => isBoardList(c) && limitOf(c) > 25);
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.ids()).toHaveLength(60);
  });

  test("a board list refused at one board a page fails the run", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    refuse(fake, isBoardList);
    await expect(mondayHarness(fake).run(null)).rejects.toThrow(UNEXPECTED);
  });

  test("one board that is too complex is read with fewer items a page, first and later pages", async () => {
    const fake = new FakeMonday([board("1", many(60))]);
    refuse(fake, (c) => !isBoardList(c) && (isNextPage(c) ? limitOf(c) > 20 : limitOf(c) > 12));
    const h = mondayHarness(fake);
    await h.run(null);
    expect(h.ids()).toHaveLength(60);
  });

  test("a single item that is too complex fails the run", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    refuse(fake, (c) => c.query.includes("items_page"));
    await expect(mondayHarness(fake).run(null)).rejects.toThrow(UNEXPECTED);
  });
});

describe("monday sync: a failed request", () => {
  test("names the status and nothing monday answered", async () => {
    const fake = new FakeMonday([board("1", [item("10", RECENT)])]);
    const answer = { status: 500, body: { error_message: "secret account detail" } };
    // The first call asks for the day's limit, where a refusal is an answer; the second lists boards.
    fake.failures.push(answer, answer);
    const failed = mondayHarness(fake).run(null);
    await expect(failed).rejects.toBeInstanceOf(SyncRequestFailedError);
    await expect(failed).rejects.toThrow(/^monday\.com boards and items: HTTP 500$/);
  });
});

describe("monday sync: boards and places that are gone", () => {
  test("a listed board monday no longer shows does not hold up the others", async () => {
    const boards = [board("1", [item("10", RECENT)]), board("2", [item("20", RECENT)])];
    const fake = new FakeMonday(boards);
    const h = mondayHarness(fake);
    const first = await h.run(null);
    fake.boards = [board("2", [item("21", RECENT)])];
    h.clock.now += 3_600_000;
    const second = await h.run(first.cursor);
    expect(second.hasMore).toBe(false);
    expect(h.ids()).toContain("21");
  });

  test("a subitem board the token cannot see is dropped, and asked for once a run", async () => {
    const parent = item("10", RECENT, { subitems: [{ id: "20", board: "99" }] });
    const fake = new FakeMonday([board("1", [parent])]);
    const h = mondayHarness(fake);
    const result = await h.run(null);
    expect(result.hasMore).toBe(false);
    expect(h.ids()).toEqual(["10"]);
    const asked = fake.calls.filter(
      (c) => (c.variables["ids"] as string[] | undefined)?.[0] === "99",
    );
    expect(asked).toHaveLength(1);
  });

  test("a page position kept too long is not tried: the board is read from its newest item", async () => {
    const fake = new FakeMonday([board("1", many(30))]);
    const h = mondayHarness(fake);
    const state = decodeCursor((await h.run(null)).cursor);
    if (state === null) throw new Error("no cursor");
    h.db.run("DELETE FROM item WHERE service = 'monday'");
    state.marks = {};
    state.pass = {
      floor: DAY_START - 30 * 86_400_000,
      queue: ["1"],
      partial: { "1": { cursor: "1:25", at: h.clock.now, newest: RECENT } },
    };
    h.clock.now += 56 * 60_000;
    await h.run(encodeCursor(state));
    expect(h.ids()).toHaveLength(30);
  });
});

describe("monday sync: the stored cursor", () => {
  test("keeps everything it was given", () => {
    const state = freshCursor("42@https://acme.monday.com");
    state.boards = [{ id: "1", name: "B", multiLevel: false, columns: [] }];
    state.boardsAt = 5;
    state.hidden = ["2"];
    state.marks = { "1": 7 };
    state.pass = { floor: 1, queue: ["1"], partial: {} };
    state.size = { boards: 3, items: 4 };
    state.report = { dailyCalls: 9, boardsWithoutColumns: [] };
    expect(decodeCursor(encodeCursor(state))).toEqual(state);
  });

  test("a damaged part falls back to its default, and a cursor without an account is none", () => {
    const account = "42@https://acme.monday.com";
    const damaged = {
      account,
      boardsAt: "x",
      hidden: "x",
      marks: [],
      pass: { floor: "x" },
      size: { boards: 0, items: 1000 },
    } as unknown as ReturnType<typeof freshCursor>;
    expect(decodeCursor(encodeCursor(damaged))).toMatchObject({
      account,
      boardsAt: 0,
      hidden: [],
      pass: null,
      size: { boards: 25, items: 25 },
      report: { boardsWithoutColumns: [] },
    });
    expect(decodeCursor(encodeCursor({ ...damaged, account: 1 as unknown as string }))).toBeNull();
    expect(decodeCursor("not a cursor")).toBeNull();
  });
});
