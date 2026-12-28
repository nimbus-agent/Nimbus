import { describe, expect, test } from "bun:test";
import { policyDocumentHash as hash, policyStatements } from "./canonical.ts";

const base = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: ["s3:GetObject"],
      Resource: ["*"],
      Condition: { StringEquals: { "aws:x": ["a"] } },
    },
  ],
};
const [statement] = base.Statement;
const withStatement = (more: object) => ({ ...base, Statement: [{ ...statement, ...more }] });

describe("the same policy", () => {
  test.each([
    ["keys in another order", { Statement: base.Statement, Version: base.Version }],
    ["a single statement", { ...base, Statement: statement }],
    ["a single action and resource", withStatement({ Action: "s3:GetObject", Resource: "*" })],
    ["another case of the action", withStatement({ Action: ["S3:getobject"] })],
    ["a single condition value", withStatement({ Condition: { StringEquals: { "aws:x": "a" } } })],
  ])("%s", (_name, document) => {
    expect(hash(document)).toBe(hash(base) ?? "");
  });
});

describe("another policy", () => {
  test.each([
    ["another resource, in case only", withStatement({ Resource: ["arn:X"] })],
    ["an added action", withStatement({ Action: ["s3:GetObject", "s3:PutObject"] })],
    ["a deny", withStatement({ Effect: "Deny" })],
    ["no condition", withStatement({ Condition: undefined })],
    ["another condition value", withStatement({ Condition: { StringEquals: { "aws:x": "A" } } })],
    ["another version", { ...base, Version: "2008-10-17" }],
    ["NotAction", withStatement({ Action: undefined, NotAction: ["s3:GetObject"] })],
    ["a second statement", { ...base, Statement: [statement, statement] }],
  ])("%s", (_name, document) => {
    expect(hash(document)).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(document)).not.toBe(hash(base) ?? "");
  });

  test("the order of actions and of statements counts", () => {
    const two = (a: string, b: string) => hash(withStatement({ Action: [a, b] }));
    expect(two("a:b", "c:d")).not.toBe(two("c:d", "a:b") ?? "");
  });

  test("a list and an object that would print alike are told apart", () => {
    const of = (value: unknown) => hash(withStatement({ Sid: value }));
    expect(of(["object", ["a", 1]])).not.toBe(of({ a: 1 }) ?? "");
  });
});

test.each([[null], ["text"], [[]], [{}], [{ Statement: "x" }], [{ Statement: [1] }]])(
  "%p is no policy document",
  (value) => {
    expect(hash(value)).toBeUndefined();
    expect(policyStatements(value)).toBeUndefined();
  },
);

test("a condition of an odd form is still part of the hash", () => {
  expect(hash(withStatement({ Condition: "x" }))).not.toBe(
    hash(withStatement({ Condition: { StringEquals: "x" } })) ?? "",
  );
});
