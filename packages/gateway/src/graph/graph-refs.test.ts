import { describe, expect, test } from "bun:test";

import { extractCommitShas, extractIssueRefs } from "./graph-refs.ts";

test("extracts GitHub-style numeric issue references", () => {
  expect(extractIssueRefs("closes #4 and fixes #17")).toEqual({
    numeric: [4, 17],
    azureTickets: [],
    ticketKeys: [],
  });
});

test("extracts ticket keys", () => {
  expect(extractIssueRefs("part of NIM-88, follows ABC-7")).toEqual({
    numeric: [],
    azureTickets: [],
    ticketKeys: ["NIM-88", "ABC-7"],
  });
});

test("deduplicates and preserves first-seen order", () => {
  expect(extractIssueRefs("#4 #4 NIM-1 NIM-1 #9")).toEqual({
    numeric: [4, 9],
    azureTickets: [],
    ticketKeys: ["NIM-1"],
  });
});

test("ignores lowercase and over-long keys that are not ticket keys", () => {
  expect(extractIssueRefs("abc-1 and VERYLONGPROJECT-2")).toEqual({
    numeric: [],
    azureTickets: [],
    ticketKeys: [],
  });
});

test("ignores a bare hash with no digits", () => {
  expect(extractIssueRefs("# heading and #")).toEqual({
    numeric: [],
    azureTickets: [],
    ticketKeys: [],
  });
});

test("handles empty input", () => {
  expect(extractIssueRefs("")).toEqual({ numeric: [], azureTickets: [], ticketKeys: [] });
});

test("standards references in prose are not ticket keys", () => {
  expect(
    extractIssueRefs("encode as UTF-8 per RFC-2119, hash with SHA-256, scan CVE-2024-1234"),
  ).toEqual({
    numeric: [],
    azureTickets: [],
    ticketKeys: [],
  });
});

test("real tracker keys still match after the stoplist", () => {
  expect(extractIssueRefs("NIM-88 and ABC-7 remain")).toEqual({
    numeric: [],
    azureTickets: [],
    ticketKeys: ["NIM-88", "ABC-7"],
  });
});

test("extracts 7-to-40 character hex SHAs", () => {
  expect(extractCommitShas("see a1b2c3d and 0123456789abcdef0123456789abcdef01234567")).toEqual([
    "a1b2c3d",
    "0123456789abcdef0123456789abcdef01234567",
  ]);
});

test("ignores short hex runs and decimal numbers", () => {
  expect(extractCommitShas("abc123 and 1234567")).toEqual(["1234567"]);
});

test("deduplicates SHAs", () => {
  expect(extractCommitShas("a1b2c3d a1b2c3d")).toEqual(["a1b2c3d"]);
});

describe("extractIssueRefs: Azure DevOps' AB#123", () => {
  test.each([
    ["Fixes AB#123", [123], []],
    ["fixes ab#123.", [123], []],
    ["(AB#123)", [123], []],
    ["AB#1, AB#2 and AB#1", [1, 2], []],
    ["AB#12 closes #34", [12], [34]],
    ["CAB#123", [], [123]],
    ["my_AB#123", [], [123]],
    ["#123", [], [123]],
    ["AB #123", [], [123]],
    ["AB-123", [], []],
  ])("%s", (text, azureTickets, numeric) => {
    expect(extractIssueRefs(text)).toMatchObject({ azureTickets, numeric });
  });
});
