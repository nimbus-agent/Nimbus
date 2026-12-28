// packages/gateway/src/connectors/connector-writes/kubecost-cost-rows.ts
// The Kubecost budget writes (`@nimbus-dev/connectors` 0.32.0). Owner rulings 2026-12-22, the same as
// the Vantage budget rows: all three are Wave 4 with a typed confirm, an update or delete on the
// budget's WHOLE id (Kubecost issues it, so no tail of it names the budget) and the create on its
// name, since Kubecost issues the id only once the budget exists. The update and delete are read
// first by `kubecost_budget_get`; the create has no reader (nothing exists yet to read) and is never
// offered to the model (`model-offerable.ts`). Kept out of `cloud-infra.ts`; spread into the one row
// table by `index.ts`.

import { kubecostBudgetReadArgs, selectKubecostBudget } from "./kubecost-cost-readers.ts";
import {
  type BeforeStateReader,
  type ConnectorWritePreviewTemplate,
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withConfirm,
  withPreview,
} from "./types.ts";

/** A Wave 4 Kubecost budget row: a preview, a reader when the budget already exists, and a typed confirm. */
function budgetRow(
  toolId: string,
  actionType: string,
  preview: ConnectorWritePreviewTemplate,
  confirm: string,
  before?: BeforeStateReader,
): ConnectorWriteRow {
  const previewed = withPreview(row(toolId, actionType, "mesh", 4), preview);
  return withConfirm(before === undefined ? previewed : withBefore(previewed, before), {
    template: confirm,
  });
}

const BUDGET_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "kubecost_budget_get",
  args: kubecostBudgetReadArgs,
  select: selectKubecostBudget,
};

const UNCHANGED = "(not set: unchanged)";

export const KUBECOST_COST_ROWS: readonly ConnectorWriteRow[] = [
  budgetRow(
    "kubecost_budget_create",
    "kubecost.budget.create",
    {
      target: "{name}",
      summary: "Create Kubecost budget {name}",
      fields: [
        textField("budgetType", "Type"),
        textField("values", "Covers"),
        textField("interval", "Resets"),
        textField("intervalDay", "Reset day", "(not set)"),
        textField("spendLimit", "Spend limit"),
      ],
    },
    "create budget {name}",
  ),
  budgetRow(
    "kubecost_budget_update",
    "kubecost.budget.update",
    {
      target: "{budgetId}",
      summary: "Change Kubecost budget {budgetId}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField(
          "values",
          "New coverage",
          "(not set: unchanged; if given it replaces everything the budget covers)",
        ),
        textField("interval", "New interval", UNCHANGED),
        textField("intervalDay", "New reset day", UNCHANGED),
        textField("spendLimit", "New spend limit", UNCHANGED),
      ],
    },
    "update budget {budgetId}",
    {
      ...BUDGET_READER,
      argKeys: ["budgetId", "name", "values", "interval", "intervalDay", "spendLimit"],
    },
  ),
  budgetRow(
    "kubecost_budget_delete",
    "kubecost.budget.delete",
    {
      target: "{budgetId}",
      summary: "Delete Kubecost budget {budgetId}, with its alert actions",
      fields: [],
    },
    "delete budget {budgetId}",
    { ...BUDGET_READER, argKeys: ["budgetId"] },
  ),
];
