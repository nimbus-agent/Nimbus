// packages/gateway/src/connectors/connector-writes/vantage-cost-rows.ts
// The Vantage budget writes (`@nimbus-dev/connectors` 0.31.0). Owner rulings 2026-12-22, the same as
// the AWS, Azure and GCP budget rows: all three are Wave 4 with a typed confirm, an update or delete
// on the budget's WHOLE token (`bdgt_…`; Vantage issues it, so no tail of it names the budget) and
// the create on its name, since Vantage issues the token only once the budget exists. The update and
// delete are read first by `vantage_budget_get`; the create has no reader (nothing exists yet to
// read) and is never offered to the model (`model-offerable.ts`). Kept out of `cloud-infra.ts`;
// spread into the one row table by `index.ts`.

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
import { selectVantageBudget, vantageBudgetReadArgs } from "./vantage-cost-readers.ts";

/** A Wave 4 Vantage budget row: a preview, a reader when the budget already exists, and a typed confirm. */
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
  tool: "vantage_budget_get",
  args: vantageBudgetReadArgs,
  select: selectVantageBudget,
};

const UNCHANGED = "(not set: unchanged)";

export const VANTAGE_COST_ROWS: readonly ConnectorWriteRow[] = [
  budgetRow(
    "vantage_budget_create",
    "vantage.budget.create",
    {
      target: "{name}",
      summary: "Create Vantage budget {name}",
      fields: [
        textField("workspaceToken", "Workspace", "(not set: the stored workspace token)"),
        textField("costReportToken", "Cost report", "(not set)"),
        textField("type", "Type", "(not set: cost)"),
        textField("unit", "Usage unit", "(not set)"),
        textField("periods", "Periods"),
        textField("cadence", "Repeats", "(not set: the periods do not repeat)"),
      ],
    },
    "create budget {name}",
  ),
  budgetRow(
    "vantage_budget_update",
    "vantage.budget.update",
    {
      target: "{budgetToken}",
      summary: "Change Vantage budget {budgetToken}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField("costReportToken", "New cost report", UNCHANGED),
        textField(
          "periods",
          "New periods",
          "(not set: unchanged; if given they replace all of the budget's periods)",
        ),
      ],
    },
    "update budget {budgetToken}",
    { ...BUDGET_READER, argKeys: ["budgetToken", "name", "costReportToken", "periods"] },
  ),
  budgetRow(
    "vantage_budget_delete",
    "vantage.budget.delete",
    {
      target: "{budgetToken}",
      summary: "Delete Vantage budget {budgetToken}, with its periods and performance history",
      fields: [],
    },
    "delete budget {budgetToken}",
    { ...BUDGET_READER, argKeys: ["budgetToken"] },
  ),
];
