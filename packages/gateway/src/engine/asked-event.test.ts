import { describe, expect, test } from "bun:test";
import { askedEvent } from "./asked-event.ts";

// A Tuesday.
const NOW = Date.UTC(2026, 11, 29, 18, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TODAY = Date.UTC(2026, 11, 29);
const clock = { nowMs: NOW, zone: "UTC" };
const ask = (question: string, ignore?: string[]) => askedEvent(question, clock, ignore);

describe("a question about when something happened", () => {
  test("the kind, the event and the span", () => {
    expect(ask("Which pull requests were merged in the last week?")).toEqual({
      word: "merged",
      types: ["pr"],
      noun: "pull requests",
      fromMs: NOW - 7 * DAY,
    });
    const spans: ReadonlyArray<readonly [string, number, number?]> = [
      ["PRs merged in the past 3 days", NOW - 3 * DAY],
      ["how many MRs were merged this month?", NOW - 30 * DAY],
      ["PRs merged within the last 12 hours", NOW - 12 * HOUR],
      ["what PRs were merged today?", TODAY],
      ["what PRs were merged yesterday?", TODAY - DAY, TODAY],
      ["PRs merged since yesterday", TODAY - DAY],
      ["PRs merged since Monday", TODAY - DAY],
      ["PRs merged since Tuesday", TODAY],
      ["PRs merged since last Tuesday", TODAY - 7 * DAY],
      ["PRs merged since last Wednesday", TODAY - 6 * DAY],
      ["PRs merged since 2026-12-01", Date.UTC(2026, 11, 1)],
    ];
    for (const [question, fromMs, toMs] of spans) {
      const got = ask(question);
      expect([question, got?.word, got?.fromMs, got?.toMs]).toEqual([
        question,
        "merged",
        fromMs,
        toMs,
      ]);
    }
  });

  test("tickets, incidents and deployments; the last two happen, so they need no verb", () => {
    expect(ask("Which tickets were created since Monday?")).toMatchObject({
      word: "opened",
      types: ["issue"],
    });
    expect(ask("issues resolved in the last week")?.word).toBe("resolved");
    expect(ask("Were there any incidents yesterday?")).toMatchObject({
      word: "opened",
      types: ["incident", "response_incident"],
    });
    expect(ask("deployments today")?.word).toBe("started");
  });

  test("a state beside the event", () => {
    expect(ask("which open tickets were created in the last week?")).toMatchObject({
      word: "opened",
      state: "open",
    });
  });

  test("the newest, without a span", () => {
    for (const question of ["What is the newest pull request?", "show me the latest PRs"]) {
      const got = ask(question);
      expect([got?.word, got?.fromMs]).toEqual(["opened", undefined]);
    }
    expect(ask("What was the last merged pull request?")?.word).toBe("merged");
    expect(ask("when was the last deployment?")?.word).toBe("started");
  });

  test("a repository the caller knows is no topic", () => {
    const question = "Which PRs of acme/shop were merged in the last week?";
    expect(ask(question)).toBeUndefined();
    expect(ask(question, ["acme/shop"])?.word).toBe("merged");
  });

  test("everything else is left to the word search", () => {
    for (const question of [
      "Which pull requests about payments were merged in the last week?",
      "Which pull requests were not merged in the last week?",
      "Which pull requests changed in the last week?",
      "pull requests from yesterday",
      "Which PRs were opened and merged in the last week?",
      "Which issues and PRs were opened in the last week?",
      "Which PRs were merged since yesterday or in the last month?",
      "Which PRs were merged since 2026-13-45?",
      "Which PRs were merged since 2027-05-01?",
      'PRs merged in the last week with "today" in them',
      "Which issues were merged in the last week?",
      "Who merged the pull request?",
      "what is new?",
      "",
    ]) {
      expect([question, ask(question)]).toEqual([question, undefined]);
    }
  });
});
