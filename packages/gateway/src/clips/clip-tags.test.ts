import { expect, test } from "bun:test";
import { storedClipTags } from "./clip-tags.ts";

test("the stored tags are read back, and only the strings among them", () => {
  expect(storedClipTags('{"tags":["billing",7,"on call"]}')).toEqual(["billing", "on call"]);
});

test.each([
  ["no row", undefined],
  ["no metadata", null],
  ["not JSON", "{tags:"],
  ["not an object", "3"],
  ["no tags", '{"mode":"article"}'],
  ["tags that are not a list", '{"tags":"billing"}'],
])("%s is no tags", (_label, metadata) => {
  expect(storedClipTags(metadata)).toEqual([]);
});
