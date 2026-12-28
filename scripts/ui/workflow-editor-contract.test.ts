// What the desktop app's workflow editor writes is what the gateway runs.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSteps } from "../../packages/gateway/src/automation/workflow-steps.ts";
import {
  draftsFromStepsJson,
  emptyPromptDraft,
  type StepDraft,
  stepsJsonFromDrafts,
} from "../../packages/ui/src/lib/workflow-step-drafts.ts";

function written(drafts: readonly StepDraft[]): string {
  const result = stepsJsonFromDrafts(drafts);
  if (!result.ok) throw new Error(result.message);
  return result.stepsJson;
}

function roundTrip(steps: readonly unknown[]): void {
  const stored = JSON.stringify(steps);
  const drafts = draftsFromStepsJson(stored);
  if (drafts === null) throw new Error("the editor could not read the steps");
  const out = written(drafts);
  expect(JSON.parse(out)).toEqual(steps);
  expect(parseWorkflowSteps(out)).toEqual(parseWorkflowSteps(stored));
}

const QUERY = {
  kind: "query",
  label: "old-mail",
  query: {
    service: "gmail",
    type: "email",
    where: [{ olderThanDays: 30 }],
    select: "external_id",
    limit: 5,
  },
};

describe("workflow editor and gateway parser", () => {
  test("a new prompt step runs", () => {
    const draft = emptyPromptDraft();
    const out = written([{ ...draft, prompt: "Summarise yesterday's pull requests" }]);
    expect(parseWorkflowSteps(out)).toEqual([
      { kind: "run", run: "Summarise yesterday's pull requests" },
    ]);
  });

  test("a prompt step keeps its label, continueOnError and when", () => {
    roundTrip([
      QUERY,
      { run: "Summarise", label: "sum", continueOnError: true },
      { kind: "run", run: "Post it", when: [{ count: "old-mail", gt: 0 }] },
    ]);
  });

  test("query, write and report steps survive", () => {
    roundTrip([
      QUERY,
      {
        kind: "report",
        label: "render",
        report: {
          name: "weekly",
          scope: { service: "github" },
          period: "week",
          tz: "Europe/Berlin",
          kind: "slack",
          format: "text",
          breakdown: "list",
          template: "{total}",
        },
      },
      {
        kind: "write",
        tool: "gmail_thread_archive",
        input: { threadId: { from: "old-mail", column: "external_id" } },
      },
    ]);
  });

  test("a step of another kind is shown as JSON, whatever else it holds", () => {
    const drafts = draftsFromStepsJson('[{"kind":"query","run":"x"}]');
    expect(drafts?.map((d) => d.kind)).toEqual(["json"]);
  });

  test("the steps the app used to write are shown, and are not saved as they are", () => {
    const drafts = draftsFromStepsJson('[{"tool":"github.tag","params":{}}]');
    expect(drafts?.map((d) => d.kind)).toEqual(["json"]);
    expect(stepsJsonFromDrafts(drafts ?? []).ok).toBe(false);
  });
});
