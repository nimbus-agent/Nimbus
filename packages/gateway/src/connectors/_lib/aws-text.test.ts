import { expect, test } from "bun:test";
import { ACCESS_KEY, SESSION_KEY } from "../guardduty/testing/findings.ts";
import { awsAccountId, awsText } from "./aws-text.ts";

test("one line, without keys, and cut last", () => {
  expect(awsText(`a\n\u001b[31mb ${ACCESS_KEY}`, 100)).toBe(`a [31mb ****${ACCESS_KEY.slice(-4)}`);
  // An invisible character inside a key does not hide it, and a cut never leaves half of one.
  expect(awsText(`${SESSION_KEY.slice(0, 9)}\u200b${SESSION_KEY.slice(9)}`, 100)).toBe(
    `****${SESSION_KEY.slice(-4)}`,
  );
  expect(awsText(`12345 ${ACCESS_KEY}`, 12)).toBe(`12345 ****${ACCESS_KEY.slice(-4, -3)}…`);
  for (const nothing of [null, 7, "", " \n "]) expect(awsText(nothing, 9)).toBeNull();
});

test("an account is twelve digits", () => {
  expect(awsAccountId("123456789012")).toBe("123456789012");
  for (const other of ["12345678901", "123456789012\n", 123456789012, null]) {
    expect(awsAccountId(other)).toBeNull();
  }
});
