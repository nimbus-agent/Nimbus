import { describe, expect, test } from "bun:test";
import { unseenEvents } from "./event-window.ts";

const READ = "2027-01-05T10:00:00Z";
const ids = (items: readonly unknown[], through: string | undefined, seen?: Map<number, number>) =>
  unseenEvents(items, { through, seen }).map((e) => e["id"]);

describe("unseenEvents", () => {
  const newer = { id: 1, created_at: "2027-01-05T10:00:01Z" };
  const same = { id: 2, created_at: READ };
  const older = { id: 3, created_at: "2027-01-05T09:55:00Z" };

  test("without recorded ids, only what is newer than the newest one read", () => {
    expect(ids([newer, same, older], READ)).toEqual([1]);
  });

  test("with them, a late one is kept too", () => {
    expect(ids([newer, same, older], READ, new Map([[2, Date.parse(READ)]]))).toEqual([1, 3]);
  });

  test("an event whose time cannot be read is kept", () => {
    expect(ids([{ id: 4 }, { id: 5, created_at: "soon" }], READ)).toEqual([4, 5]);
  });

  test("with nothing read yet, or an unreadable mark, every event is kept", () => {
    expect(ids([newer, older], undefined)).toEqual([1, 3]);
    expect(ids([newer, older], "soon")).toEqual([1, 3]);
  });
});
