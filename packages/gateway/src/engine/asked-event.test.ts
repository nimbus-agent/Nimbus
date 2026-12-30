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
      ["how many MRs were merged this month?", Date.UTC(2026, 11, 1)],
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

  test("the last change, of tickets and pull requests", () => {
    for (const [question, type] of [
      ["Which tickets were updated this week?", "issue"],
      ["Which pull requests changed in the last week?", "pr"],
      ["recently updated issues since Monday", "issue"],
      ["What is the last updated ticket?", "issue"],
    ] as const) {
      const got = ask(question);
      expect([question, got?.word, got?.types]).toEqual([question, "updated", [type]]);
    }
    expect(ask("Which open tickets were updated today?")).toMatchObject({
      word: "updated",
      state: "open",
      fromMs: TODAY,
    });
  });

  describe("weeks and months", () => {
    const day = (y: number, mo: number, d: number) => Date.UTC(y, mo - 1, d);
    const span = (words: string, at: Partial<Parameters<typeof askedEvent>[1]> = {}) => {
      const got = askedEvent(`Which tickets were updated ${words}?`, { ...clock, ...at });
      return got === undefined ? undefined : [got.fromMs, got.toMs];
    };

    test("of the calendar, and running back from now", () => {
      expect(span("this week")).toEqual([day(2026, 12, 28), undefined]);
      expect(span("last week")).toEqual([day(2026, 12, 21), day(2026, 12, 28)]);
      expect(span("since last week")).toEqual([day(2026, 12, 21), undefined]);
      expect(span("last month")).toEqual([day(2026, 11, 1), day(2026, 12, 1)]);
      expect(span("since last month")).toEqual([day(2026, 11, 1), undefined]);
      for (const words of ["in the", "over the", "within the", "during the"]) {
        expect(span(`${words} last week`)).toEqual([NOW - 7 * DAY, undefined]);
      }
      expect(span("over the past week")).toEqual([NOW - 7 * DAY, undefined]);
      expect(span("past month")).toEqual([NOW - 30 * DAY, undefined]);
      expect(span("in the last 2 weeks")).toEqual([NOW - 14 * DAY, undefined]);
    });

    test("the first day of the week, on it and on the day before", () => {
      const from = (first: "monday" | "sunday" | "saturday", nowMs: number) =>
        span("this week", { weekStart: first, nowMs })?.[0];
      expect(from("sunday", NOW)).toBe(day(2026, 12, 27));
      expect(from("saturday", NOW)).toBe(day(2026, 12, 26));
      expect(from("sunday", day(2026, 12, 27))).toBe(day(2026, 12, 27));
      expect(from("sunday", day(2026, 12, 27) - 1)).toBe(day(2026, 12, 20));
      expect(from("monday", day(2026, 12, 28) - 1)).toBe(day(2026, 12, 21));
    });

    test("across a year, and in January the month before", () => {
      const nowMs = day(2027, 1, 2);
      expect(span("this week", { nowMs })).toEqual([day(2026, 12, 28), undefined]);
      expect(span("last month", { nowMs })).toEqual([day(2026, 12, 1), day(2027, 1, 1)]);
    });

    test("whole local days over a change of the clocks", () => {
      // Berlin leaves summer time on Sunday 2026-10-25; the week from Monday 10-19 has 169 hours.
      const at = { zone: "Europe/Berlin", nowMs: Date.UTC(2026, 9, 27, 12) };
      expect(span("last week", at)).toEqual([Date.UTC(2026, 9, 18, 22), Date.UTC(2026, 9, 25, 23)]);
      const spring = { zone: "Europe/Berlin", nowMs: Date.UTC(2026, 2, 31, 12) };
      expect(span("last week", spring)).toEqual([
        Date.UTC(2026, 2, 22, 23),
        Date.UTC(2026, 2, 29, 22),
      ]);
    });

    test("the day of the zone, not of UTC", () => {
      const nowMs = Date.UTC(2026, 11, 28, 5);
      expect(span("this week", { zone: "America/Los_Angeles", nowMs })?.[0]).toBe(
        Date.UTC(2026, 11, 21, 8),
      );
    });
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
      "Which tickets changed title this week?",
      "Which tickets had their title changed this week?",
      "Which tickets changed project this week?",
      "Which tickets changed to closed this week?",
      "Which tickets changed status this week?",
      "Which tickets were updated last time?",
      "Which tickets were updated by Dana this week?",
      "Which tickets were not updated this week?",
      "Which incidents were updated this week?",
      "Which tickets were updated and resolved this week?",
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
