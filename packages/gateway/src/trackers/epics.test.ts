import { describe, expect, test } from "bun:test";

import {
  AZURE_DEVOPS_TRACKER,
  type EpicAlias,
  JIRA_TRACKER,
  LINEAR_TRACKER,
  MONDAY_TRACKER,
} from "./epics.ts";
import { EPIC_TRACKERS, epicTrackerFor } from "./registry.ts";

describe("epic tracker descriptors", () => {
  test("epicTrackerFor maps the covered services and nothing else", () => {
    expect(epicTrackerFor("jira")).toBe(JIRA_TRACKER);
    expect(epicTrackerFor("linear")).toBe(LINEAR_TRACKER);
    expect(epicTrackerFor("monday")).toBe(MONDAY_TRACKER);
    expect(epicTrackerFor("azure_devops")).toBe(AZURE_DEVOPS_TRACKER);
    expect(epicTrackerFor("asana")).toBeUndefined();
    expect(epicTrackerFor("")).toBeUndefined();
    expect(EPIC_TRACKERS).toEqual([
      JIRA_TRACKER,
      LINEAR_TRACKER,
      MONDAY_TRACKER,
      AZURE_DEVOPS_TRACKER,
    ]);
  });

  test("every isEpicSql carries its own service test (the never-blend guarantee)", () => {
    expect(JIRA_TRACKER.isEpicSql("item")).toContain("item.service = 'jira'");
    expect(LINEAR_TRACKER.isEpicSql("item")).toContain("item.service = 'linear'");
    expect(MONDAY_TRACKER.isEpicSql("item")).toContain("item.service = 'monday'");
    expect(AZURE_DEVOPS_TRACKER.isEpicSql("item")).toContain("item.service = 'azure_devops'");
  });

  test("Jira fragments", () => {
    expect(JIRA_TRACKER.isEpicSql("epic")).toBe(
      "epic.service = 'jira' AND json_valid(epic.metadata) AND json_extract(epic.metadata, '$.issue_type') = 'Epic'",
    );
    expect(JIRA_TRACKER.childOfSql("child", "epic")).toBe(
      "json_extract(child.metadata, '$.parent_key') = epic.external_id",
    );
    expect(JIRA_TRACKER.displayKeySql("item")).toBe("item.external_id");
  });

  test("Linear fragments read the project id from the epic ROW and never show the UUID", () => {
    expect(LINEAR_TRACKER.isEpicSql("item")).toBe(
      "item.service = 'linear' AND item.type = 'project'",
    );
    expect(LINEAR_TRACKER.childOfSql("child", "epic")).toBe(
      "child.type = 'issue' AND json_extract(child.metadata, '$.project_id') = epic.external_id",
    );
    expect(LINEAR_TRACKER.displayKeySql("item")).toContain("$.slug_id");
    expect(LINEAR_TRACKER.displayKeySql("item")).toContain("item.title");
    expect(LINEAR_TRACKER.displayKeySql("item")).not.toContain("external_id");
  });

  test.each(EPIC_TRACKERS.map((t) => [t.service, t] as const))(
    "%s: what is said of an epic without usable children names it, and what to do",
    (_service, tracker) => {
      const none = tracker.noChildrenDetail("THE-EPIC");
      const unlinked = tracker.noChildrenWithPrsDetail("THE-EPIC", 7);
      for (const text of [none, unlinked]) {
        expect(text).toStartWith("`THE-EPIC` has ");
        expect(text).toContain("pass `--service`, or re-run once");
      }
      expect(none).not.toContain("7");
      expect(unlinked).toContain("has 7 ");
      expect(unlinked).toContain("none resolve to a merged pull request yet");
    },
  );

  test("the alias is a closed union", () => {
    const ok: EpicAlias[] = ["item", "epic", "child"];
    expect(ok).toHaveLength(3);
    // @ts-expect-error a free-form alias is not accepted (I9: fragments take compile-time literals)
    JIRA_TRACKER.isEpicSql("x; DROP TABLE item");
    // @ts-expect-error the child alias is the literal "child"
    JIRA_TRACKER.childOfSql("epic", "epic");
  });
});
