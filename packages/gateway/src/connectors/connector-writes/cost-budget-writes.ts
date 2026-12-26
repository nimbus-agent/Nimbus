// packages/gateway/src/connectors/connector-writes/cost-budget-writes.ts
// What the budget writes of Datadog, CloudHealth and Flexera (connectors 0.36.0) have in common
// besides their amounts: a budget is named by `budgetId`, read by one tool, and shown as the shared
// budget with the vendor's own facts between. Imports nothing from the row table.
import {
  type BeforeInput,
  type BeforePicked,
  beforeReplyJson,
  nonEmptyString,
  presentFields,
  requiredStringAt,
  shownHead,
  stringAt,
} from "./before-select.ts";
import { changedTo, selectBudgetFields } from "./cost-budget-fields.ts";
import type { BeforeStateField, BeforeStateReader } from "./types.ts";

export const UNCHANGED = "(not set: unchanged)";

/** The read's input: the write's budget id, or undefined when it has none. */
export function budgetIdArgs(input: BeforeInput): Record<string, unknown> | undefined {
  const budgetId = nonEmptyString(input["budgetId"]);
  return budgetId === undefined ? undefined : { budgetId };
}

/** The reply, which must be of the object `id` names: another one throws. */
export function replyOf(reply: unknown, id: unknown, what: string): object {
  const j = beforeReplyJson(reply);
  if (requiredStringAt(j, ["id"]) !== id || typeof j !== "object" || j === null) {
    throw new Error(`before reply: not the ${what} the write names`);
  }
  return j;
}

type Facts = readonly (readonly [string, string | undefined])[];

export interface BudgetReaderSpec {
  /** The vendor's own facts, with the new value of each the call changes. */
  readonly about: (reply: unknown, picked: BeforePicked) => Facts;
  readonly amounts: (reply: unknown, picked: BeforePicked) => readonly BeforeStateField[];
}

/** The reader of an existing budget. The row adds which of the write's inputs it is given. */
export function budgetReader(
  tool: string,
  spec: BudgetReaderSpec,
): Pick<BeforeStateReader, "tool" | "select"> {
  return {
    tool,
    select(reply, picked) {
      const budgetId = picked["budgetId"];
      const j = replyOf(reply, budgetId, "budget");
      // The shared fields match a reply on `name`. These budgets are named by their id, checked
      // above, and `name` is a display name an update may change. A vendor names a currency or a
      // unit, never both.
      const [budget, ...shared] = selectBudgetFields(
        { ...j, name: budgetId, unit: stringAt(j, ["unit"]) ?? stringAt(j, ["currency"]) },
        { name: budgetId },
        { periodKey: "period" },
      );
      return [
        ...(budget === undefined ? [] : [budget]),
        ...presentFields([
          ["Name", shownHead(changedTo(stringAt(j, ["name"]), picked["name"]))],
          ...spec.about(j, picked).map(([label, value]) => [label, shownHead(value)] as const),
        ]),
        ...shared,
        ...spec.amounts(j, picked),
      ];
    },
  };
}
