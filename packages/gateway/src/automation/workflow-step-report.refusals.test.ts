import { describe, expect, test } from "bun:test";

import { costReportToolFor } from "../connectors/connector-writes/cost-report-rows.ts";
import { parseWorkflowSteps, WorkflowStepsError } from "./workflow-steps.ts";

const REPORT = {
  kind: "report",
  label: "render",
  report: {
    name: "checkout-weekly",
    scope: { product: "checkout" },
    period: "week",
    tz: "Europe/Berlin",
    kind: "slack",
    format: "markdown",
    breakdown: "list",
    template: "Checkout: {total}",
    subject: null,
  },
};

const post = (input: Record<string, unknown>) => ({
  kind: "write",
  label: "post",
  tool: costReportToolFor("slack"),
  input,
});

function refusal(steps: unknown[]): string {
  try {
    parseWorkflowSteps(JSON.stringify(steps));
  } catch (e) {
    if (e instanceof WorkflowStepsError) return e.message;
    throw e;
  }
  throw new Error("expected a refusal");
}

const report = (over: Record<string, unknown>) => ({
  ...REPORT,
  report: { ...REPORT.report, ...over },
});

describe("report step shape refusals", () => {
  test("the report must be an object with a well-formed name and a real time zone", () => {
    expect(refusal([{ ...REPORT, report: "weekly" }])).toBe(
      "step 1 (report): report must be an object",
    );
    expect(refusal([report({ name: "Weekly Report" })])).toBe(
      "step 1 (report): name must be lowercase letters, digits and -, 1 to 64",
    );
    expect(refusal([report({ tz: "Mars/Olympus" })])).toBe(
      "step 1 (report): tz must be an IANA time zone such as Europe/Berlin",
    );
  });

  test("a report value needs a label and a known part", () => {
    expect(
      refusal([REPORT, post({ channel: { const: "C0" }, text: { report: "", part: "body" } })]),
    ).toContain("needs a report (a report step label)");
    expect(
      refusal([
        REPORT,
        post({ channel: { const: "C0" }, text: { report: "render", part: "footer" } }),
      ]),
    ).toContain("part must be body or subject");
  });

  test("only the row's body field takes the body", () => {
    expect(refusal([REPORT, post({ channel: { report: "render", part: "body" } })])).toContain(
      "channel cannot take a report value",
    );
    expect(refusal([REPORT, post({ text: { report: "render", part: "subject" } })])).toContain(
      "text cannot take the report subject",
    );
  });
});
