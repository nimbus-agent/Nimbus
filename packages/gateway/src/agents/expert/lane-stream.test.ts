import { describe, expect, test } from "bun:test";
import { type ExpertLaneRow, topLaneStream } from "./lane-stream.ts";

const row = (person: string, item: string, title = item): ExpertLaneRow => ({
  person_id: person,
  display_name: person.toUpperCase(),
  item_id: item,
  title,
  modified_at: 7,
  service_id: "github",
});

describe("topLaneStream", () => {
  test("answers nothing for a lane with no rows", () => {
    expect(topLaneStream([], "pr_reviewed", 1)).toEqual({});
  });

  test("picks the person with the most rows and carries the lane's type and weight", () => {
    const out = topLaneStream(
      [row("ann", "i1"), row("bob", "i2"), row("bob", "i3")],
      "pr_authored",
      0.5,
    );
    expect(out.stream?.personId).toBe("bob");
    expect(out.stream?.displayName).toBe("BOB");
    expect(out.stream?.evidence).toEqual([
      {
        itemId: "i2",
        type: "pr_authored",
        serviceId: "github",
        title: "i2",
        modifiedAt: 7,
        weight: 0.5,
      },
      {
        itemId: "i3",
        type: "pr_authored",
        serviceId: "github",
        title: "i3",
        modifiedAt: 7,
        weight: 0.5,
      },
    ]);
  });

  test("a tie goes to the person whose row came first", () => {
    expect(
      topLaneStream([row("zed", "i1"), row("ann", "i2")], "pr_reviewed", 1).stream?.personId,
    ).toBe("zed");
  });

  test("cuts a long title to a lead", () => {
    const out = topLaneStream([row("ann", "i1", "x".repeat(600))], "pr_reviewed", 1);
    expect(out.stream?.evidence[0]?.title).toHaveLength(512);
  });
});
