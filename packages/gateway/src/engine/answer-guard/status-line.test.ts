import { describe, expect, test } from "bun:test";

import type { GivenItem } from "./given-items.ts";
import { closingFence, statusLine } from "./status-line.ts";
import { AnswerTextFilter, filterAnswerText } from "./text-filter.ts";

const jira = (externalId: string, state?: string): GivenItem => ({
  service: "jira",
  type: "issue",
  externalId,
  urls: [`https://acme.example/browse/${externalId}`],
  ...(state === undefined ? {} : { state }),
});
const forge = (service: string, type: string, externalId: string, state = "open"): GivenItem => ({
  service,
  type,
  externalId,
  urls: [`https://${service}.example/${externalId.replace(/[#!]/, "/")}`],
  state,
});

describe("statusLine", () => {
  test("shows the stored status when the answer says otherwise", () => {
    expect(statusLine([jira("SHOP-12", "Open")], "and SHOP-12?", "It is closed.")).toBe(
      "_Status in the index: SHOP-12 is Open (Jira)._",
    );
  });

  test("a key is a whole word", () => {
    const items = [jira("SHOP-1", "Open"), jira("SHOP-12", "Done")];
    expect(statusLine(items, "SHOP-12", "")).not.toContain("SHOP-1 ");
    expect(statusLine(items, "", "see WEBSHOP-12 and SHOP-123")).toBeUndefined();
    expect(statusLine(items, "", "shop-12.")).toContain("SHOP-12 is Done");
  });

  test("a pull request answers to its number with a sign or a word before it, never to a bare one", () => {
    const items = [
      forge("github", "pr", "acme/shop#42"),
      forge("github", "issue", "acme/shop#issue-7"),
      forge("gitlab", "pr", "acme/shop!9", "merged"),
    ];
    for (const text of ["#42", "PR 42", "pull request #42", "acme/shop#42", "(#42)"]) {
      expect(statusLine(items, text, "")).toBe(
        "_Status in the index: acme/shop#42 is open (GitHub)._",
      );
    }
    expect(statusLine(items, "issue 7", "")).toContain("acme/shop#7 is open (GitHub)");
    expect(statusLine(items, "", "!9")).toContain("acme/shop!9 is merged (GitLab)");
    for (const text of ["42 euro", "other/repo#42", "#421", "$42", "issue 7.5", "PR 4"]) {
      expect(statusLine(items, "", text)).toBeUndefined();
    }
  });

  test("an item that is only linked counts", () => {
    const item = jira("SHOP-12", "Open");
    expect(statusLine([{ ...item, urls: ["https://acme.example/i/5"] }], "", "")).toBeUndefined();
    const linked = [{ ...item, urls: ["https://acme.example/i/5"] }];
    expect(statusLine(linked, "", "[it](https://acme.example/i/5)")).toContain("SHOP-12");
    expect(statusLine(linked, "", "https://acme.example/i/55")).toBeUndefined();
  });

  test("no line for an unknown state, another kind of item, or an id that is no name", () => {
    expect(statusLine([jira("A-1", "unknown"), jira("A-2")], "A-1 A-2", "")).toBeUndefined();
    expect(statusLine([{ ...jira("A-1", "Open"), type: "page" }], "A-1", "")).toBeUndefined();
    expect(statusLine([forge("monday", "issue", "3463019717")], "3463019717", "")).toBeUndefined();
  });

  test("five items at most, each once, and how many more there are", () => {
    const items = [1, 1, 2, 3, 4, 5, 6].map((n) => jira(`A-${n}`, "Open"));
    const line = statusLine(items, "A-1 A-2 A-3 A-4 A-5 A-6", "") ?? "";
    expect(line.match(/is Open/g)).toHaveLength(5);
    expect(line).not.toContain("A-6");
    expect(line).toEndWith("; and 1 more._");
    expect(statusLine(items.slice(0, 6), "A-1 A-2 A-3 A-4 A-5", "")).not.toContain("more");
  });

  test("a state cannot bring a link, a picture or markup", () => {
    const state = "![x](//evil.example) `<b>_Done_";
    const line = statusLine([jira("A-1", state)], "A-1", "") ?? "";
    expect(line).toBe("_Status in the index: A-1 is x ( evil example) b Done (Jira)._");
    expect(filterAnswerText(line.replace(/index:/, "index"), [])).toBe(
      line.replace(/index:/, "index"),
    );
  });
});

describe("a line of the model that starts like Nimbus's own", () => {
  const FORGED = [
    "_Status in the index: SHOP-12 is Closed._",
    "**STATUS in the Index** : x",
    String.raw`Status in the index\: x`,
    "Status in the index : x",
    "Status in the index&#58; x",
    `Status in the index${" ".repeat(30)}: x`,
  ];

  test.each(FORGED)("says whose words it is, however it is cut: %s", (text) => {
    const whole = filterAnswerText(text, []);
    expect(whole).toMatch(/index \(the model's words\)/i);
    const pieces = new AnswerTextFilter(() => false);
    let out = "";
    for (const c of text) out += pieces.push(c);
    expect(out + pieces.end()).toBe(whole);
  });

  test("an ordinary sentence with the same words stays", () => {
    const text = "the status in the index is Open; the status in the index";
    expect(filterAnswerText(text, [])).toBe(text);
  });
});

test("closingFence closes only what is open", () => {
  expect(closingFence("a\n```ts\nx")).toBe("\n```");
  expect(closingFence("~~~~\nx\n~~~\n```")).toBe("\n~~~~");
  expect(closingFence("```\nx\n```\nb `c`")).toBe("");
});
