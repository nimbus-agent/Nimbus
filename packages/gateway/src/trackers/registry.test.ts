import { describe, expect, test } from "bun:test";

import {
  effectiveDueKind,
  epicTrackerFor,
  issueType,
  joinWords,
  SNAPSHOT_SERVICES,
  STATUS_CATEGORY_TRACKERS,
  TRACKERS,
  trackerFor,
} from "./registry.ts";

describe("the tracker list", () => {
  test("lists Jira, Linear, monday.com, Azure DevOps and GitHub, in the order briefs show them", () => {
    expect(TRACKERS.map((t) => t.service)).toEqual([
      "jira",
      "linear",
      "monday",
      "azure_devops",
      "github",
    ]);
    expect(TRACKERS.map(issueType)).toEqual([
      "jira:issue",
      "linear:issue",
      "monday:issue",
      "azure_devops:issue",
      "github:issue",
    ]);
    expect(SNAPSHOT_SERVICES).toEqual(["jira", "linear", "monday", "azure_devops", "github"]);
    expect(STATUS_CATEGORY_TRACKERS.map((t) => t.label)).toEqual([
      "Jira",
      "Linear",
      "monday.com",
      "Azure DevOps",
    ]);
  });

  test("cannot be changed at run time", () => {
    expect(Object.isFrozen(TRACKERS)).toBe(true);
    expect(TRACKERS.every((t) => Object.isFrozen(t))).toBe(true);
  });

  test("every place in the source-kinds table is its own", () => {
    const places = TRACKERS.map((t) => t.sourceOrder);
    expect(new Set(places).size).toBe(places.length);
  });

  test("an epic description belongs to the tracker that carries it", () => {
    for (const t of TRACKERS) {
      if (t.epic !== null) expect(t.epic.service as string).toBe(t.service);
    }
    expect(trackerFor("github")?.epic).toBeNull();
    expect(epicTrackerFor("github")).toBeUndefined();
  });

  test("an unlisted service is no tracker", () => {
    expect(trackerFor("gitlab")).toBeUndefined();
  });
});

describe("joinWords", () => {
  test.each([
    [[], ""],
    [["A"], "A"],
    [["A", "B"], "A and B"],
    [["A", "B", "C"], "A, B and C"],
  ])("%j", (words, expected) => {
    expect(joinWords(words, "and")).toBe(expected);
  });
});

describe("effectiveDueKind", () => {
  test("takes the tracker's own rule when the row says nothing", () => {
    expect(effectiveDueKind("jira", {})).toBe("date");
    expect(effectiveDueKind("linear", {})).toBe("date");
    expect(effectiveDueKind("azure_devops", {})).toBe("date");
    expect(effectiveDueKind("github", {})).toBe("instant");
    expect(effectiveDueKind("unlisted", {})).toBe("date");
  });

  test("a row's own due_kind wins", () => {
    expect(effectiveDueKind("jira", { due_kind: "instant" })).toBe("instant");
    expect(effectiveDueKind("github", { due_kind: "date" })).toBe("date");
  });

  test("an unknown due_kind is ignored", () => {
    expect(effectiveDueKind("github", { due_kind: "week" })).toBe("instant");
  });
});
