import { describe, expect, test } from "bun:test";
import { checkWorkflowImportConfinement } from "./check-nimbus-invariants.ts";

const ENGINE = "packages/gateway/src/engine/";
const rules = (relPath: string, contents: string): string[] =>
  checkWorkflowImportConfinement([{ relPath, contents }]).map((v) => v.rule);

// D50(b): the executor's `usesPromptText` module and its HITL frozen set may spell `workflow.import`,
// never `workflow.export`.
describe.each([`${ENGINE}executor/action-types.ts`, `${ENGINE}executor/hitl-required.ts`])(
  "D50 - %s and the method literals",
  (relPath) => {
    test("a workflow.import literal there passes", () => {
      expect(rules(relPath, 'const m = "workflow.import";')).toEqual([]);
    });

    test("a workflow.export literal there is still flagged", () => {
      expect(rules(relPath, 'const m = "workflow.export";')).toContain(
        "workflow-import-entry-confined",
      );
    });
  },
);

describe("D50 - the executor's facade holds the frozen set no longer", () => {
  test.each(["workflow.import", "workflow.export"])("it may not spell %s", (method) => {
    expect(rules(`${ENGINE}executor.ts`, `const m = "${method}";`)).toEqual([
      "workflow-import-entry-confined",
    ]);
  });
});

describe("D50 - a deleted file is not an allowed home", () => {
  test("connectors/proposable-actions.ts may not spell a method literal", () => {
    const relPath = "packages/gateway/src/connectors/proposable-actions.ts";
    expect(
      checkWorkflowImportConfinement([{ relPath, contents: 'const m = "workflow.import";' }]).map(
        (v) => v.rule,
      ),
    ).toEqual(["workflow-import-entry-confined"]);
  });
});
