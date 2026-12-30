import { describe, expect, test } from "bun:test";
import { bodyWithoutAssigneeIds, withoutAssigneeIds } from "./assignee-ids.ts";

describe("withoutAssigneeIds", () => {
  test("takes the key out at any depth, also inside metadata sent as JSON text", () => {
    const metadata = { key: "S-1", assignee_ids: ["a1"], status: "Open" };
    const reply = {
      items: [{ rawMeta: metadata }, { metadata: JSON.stringify(metadata) }],
      twice: JSON.stringify({ row: JSON.stringify(metadata) }),
    };
    const out = withoutAssigneeIds(reply);
    expect(JSON.stringify(out)).not.toContain("a1");
    expect(JSON.stringify(out)).not.toContain("assignee_ids");
    expect(out.items).toEqual([
      { rawMeta: { key: "S-1", status: "Open" } as never },
      { metadata: '{"key":"S-1","status":"Open"}' },
    ]);
  });

  test("text that was cut short loses the ids too", () => {
    const cut = '{"key":"S-1","assignee_ids":["a1","a';
    expect(withoutAssigneeIds({ cut })).toEqual({ cut: '{"key":"S-1",' });
    const nested = JSON.stringify({ m: '{"assignee_ids":["a1"],"k":1}' }).slice(0, -1);
    expect(withoutAssigneeIds([nested])[0]).not.toContain("a1");
  });

  test("a value without the key is returned as it is, and words about the key stay", () => {
    const plain = { a: 1, at: undefined };
    expect(withoutAssigneeIds(plain)).toBe(plain);
    expect(withoutAssigneeIds(undefined)).toBeUndefined();
    expect(withoutAssigneeIds({ t: "what is assignee_ids?" })).toEqual({
      t: "what is assignee_ids?",
    });
    expect(bodyWithoutAssigneeIds('"assignee_ids"')).toBe('"assignee_ids"');
  });
});
