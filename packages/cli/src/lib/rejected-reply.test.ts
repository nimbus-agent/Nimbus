import { expect, test } from "bun:test";
import { isRejectedReply } from "./rpc-errors.ts";

test("only the status counts", () => {
  expect(isRejectedReply({ status: "rejected", reason: "x" })).toBe(true);
  for (const r of [null, "rejected", {}, { status: "ok" }]) expect(isRejectedReply(r)).toBe(false);
});
