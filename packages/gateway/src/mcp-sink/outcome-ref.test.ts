import { describe, expect, test } from "bun:test";
import { outcomeRefOf } from "./outcome-ref.ts";

/** Answers in the shape each connector's tool returns them (invented sites and ids). */
describe("outcomeRefOf: what the connectors answer", () => {
  test.each([
    [
      "Jira, a created issue",
      {
        id: "10006",
        key: "ENG-6",
        self: "https://acme.example/rest/api/3/issue/10006",
      },
      "https://acme.example/browse/ENG-6",
    ],
    [
      "Jira on a path",
      { id: "1", key: "ENG-7", self: "https://acme.example/jira/rest/api/2/issue/1" },
      "https://acme.example/jira/browse/ENG-7",
    ],
    [
      "monday.com, a created item",
      {
        ok: true,
        board_id: "1",
        item: { id: "2", name: "A", url: "https://acme.monday.example/boards/1/pulses/2" },
      },
      "https://acme.monday.example/boards/1/pulses/2",
    ],
    [
      "Linear, a created issue",
      {
        issueCreate: {
          success: true,
          issue: { id: "u", identifier: "ENG-1", url: "https://linear.example/acme/issue/ENG-1" },
        },
      },
      "https://linear.example/acme/issue/ENG-1",
    ],
    [
      "GitHub: the page, not the API's address",
      {
        id: 1,
        url: "https://api.github.example/repos/o/r/issues/1",
        html_url: "https://github.example/o/r/issues/1",
        user: { html_url: "https://github.example/o" },
      },
      "https://github.example/o/r/issues/1",
    ],
    [
      "Confluence, a created page",
      { id: "5", _links: { base: "https://acme.example/wiki", webui: "/spaces/ENG/pages/5/A" } },
      "https://acme.example/wiki/spaces/ENG/pages/5/A",
    ],
    [
      "Notion, a created page",
      { id: "n", url: "https://notion.example/A-1", parent: { type: "page_id" } },
      "https://notion.example/A-1",
    ],
    [
      "Drive, a created file",
      { id: "d", webViewLink: "https://drive.example/file/d/d/view" },
      "https://drive.example/file/d/d/view",
    ],
  ])("%s", (_name, answer, link) => {
    expect(outcomeRefOf(answer)).toBe(link);
  });
});

describe("outcomeRefOf: no guess", () => {
  test.each([
    ["not an object", null],
    ["a list", [{ url: "https://a.example" }]],
    ["another scheme", { url: "javascript:alert(1)" }],
    ["no TLS", { url: "http://a.example" }],
    ["too long", { url: `https://${"a".repeat(600)}` }],
    ["a person's page inside the answer", { id: 1, user: { html_url: "https://a.example/me" } }],
    [
      "two objects, either of which could be meant",
      { content: { html_url: "https://a.example/1" }, commit: { html_url: "https://a.example/2" } },
    ],
    ["a wrapper too deep", { a: { b: { c: { url: "https://a.example" } } } }],
    [
      "Jira through Atlassian's API host",
      { key: "ENG-1", self: "https://api.atlassian.com/ex/jira/c/rest/api/3/issue/1" },
    ],
    [
      "a Jira key that is not one",
      { key: "../x", self: "https://acme.example/rest/api/3/issue/1" },
    ],
    [
      "a Jira comment, whose address is not an issue's",
      { id: "9", key: "ENG-1", self: "https://acme.example/rest/api/3/issue/1/comment/9" },
    ],
    ["a Confluence path without a site", { id: "5", _links: { webui: "/spaces/ENG/pages/5" } }],
    [
      "a Confluence path that could change the site",
      { id: "5", _links: { base: "https://acme.example", webui: ".evil.example/x" } },
    ],
  ])("%s", (_name, answer) => {
    expect(outcomeRefOf(answer)).toBeUndefined();
  });

  test("a field that is no https link is passed over for the next one", () => {
    expect(outcomeRefOf({ html_url: "http://a.example", url: "https://b.example" })).toBe(
      "https://b.example",
    );
  });
});
