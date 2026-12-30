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
      "Azure DevOps, a changed ticket",
      {
        ok: true,
        confirmed: true,
        ticket_id: 7,
        assigned_to: { name: "Ada", address: "ada@example.com" },
        page: "https://dev.azure.com/contoso/Web%20Shop/_workitems/edit/7",
      },
      "https://dev.azure.com/contoso/Web%20Shop/_workitems/edit/7",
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
      "Confluence, a site with a slash at its end",
      { id: "5", _links: { base: "https://acme.example/wiki/", webui: "/spaces/ENG/pages/5" } },
      "https://acme.example/wiki/spaces/ENG/pages/5",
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
    ["an empty sign-in is left out", { url: "https://@a.example/x" }, "https://a.example/x"],
    [
      "a character that cannot be seen is encoded",
      { url: "https://a.example/x\u3164" },
      "https://a.example/x%E3%85%A4",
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
    ["no host", { url: "https://" }],
    ["a line break", { url: "https://a.example/x\n## y" }],
    ["a terminal control character", { url: "https://a.example/\u001b[2J" }],
    ["an invisible character that turns text around", { url: "https://a.example/\u202Egnp" }],
    ["a third slash before the host", { url: "https:///a.example/x" }],
    ["a Jira address with no site in it", { key: "ENG-1", self: "https:///rest/api/3/issue/1" }],
    [
      "another thing's page beside the id of what was made",
      { id: "c1", parent: { url: "https://notion.example/parent" } },
    ],
    ["a sign-in inside the address", { url: "https://me:secret@a.example/x" }],
    [
      "a person's page as the only object",
      { ok: true, user: { html_url: "https://a.example/me" } },
    ],
    ["an error's help page", { ok: true, error: { url: "https://docs.example/err" } }],
    ["a person's page inside the answer", { id: 1, user: { html_url: "https://a.example/me" } }],
    [
      "two objects, either of which could be meant",
      { content: { html_url: "https://a.example/1" }, commit: { html_url: "https://a.example/2" } },
    ],
    [
      "the page it was put under, in an answer without an id",
      { ok: true, parent: { url: "https://notion.example/parent" } },
    ],
    ["a help page among the links", { ok: true, _links: { url: "https://docs.example/help" } }],
    ["too long once it is encoded", { url: `https://a.example/${"\u3164".repeat(200)}` }],
    ["a wrapper too deep", { a: { b: { c: { url: "https://a.example" } } } }],
    [
      "Jira through Atlassian's API host",
      { key: "ENG-1", self: "https://api.atlassian.com/ex/jira/c/rest/api/3/issue/1" },
    ],
    [
      "Atlassian's API host with a dot at its end",
      { key: "ENG-1", self: "https://api.atlassian.com./ex/jira/c/rest/api/3/issue/1" },
    ],
    [
      "Atlassian's API host, written another way",
      { key: "ENG-1", self: "https://API.atlassian.com:443/ex/jira/c/rest/api/3/issue/1" },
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
    [
      "a Confluence path that names a site",
      { id: "5", _links: { base: "https:", webui: "//evil.example/x" } },
    ],
    [
      "a Confluence site with a query",
      { id: "5", _links: { base: "https://acme.example/?a=", webui: "/x" } },
    ],
  ])("%s", (_name, answer) => {
    expect(outcomeRefOf(answer)).toBeUndefined();
  });

  test("a field that is no https link is passed over for the next one", () => {
    expect(outcomeRefOf({ html_url: "http://a.example", url: "https://b.example" })).toBe(
      "https://b.example/",
    );
  });
});
