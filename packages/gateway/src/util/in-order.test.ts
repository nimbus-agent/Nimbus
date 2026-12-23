import { expect, test } from "bun:test";
import { inOrder } from "./in-order.ts";

test("one at a time, in order, and nothing after a failure", async () => {
  const seen: string[] = [];
  const work = async (n: number): Promise<number> => {
    seen.push(`start ${String(n)}`);
    await Bun.sleep(3 - n);
    if (n === 2) throw new Error("two");
    seen.push(`end ${String(n)}`);
    return n * 10;
  };
  expect(await inOrder([0, 1], work)).toEqual([0, 10]);
  expect(seen).toEqual(["start 0", "end 0", "start 1", "end 1"]);
  seen.length = 0;
  await expect(inOrder([1, 2, 3], work)).rejects.toThrow("two");
  expect(seen).toEqual(["start 1", "end 1", "start 2"]);
  expect(await inOrder([], work)).toEqual([]);
});
