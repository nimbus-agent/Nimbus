// packages/gateway/src/connectors/connector-writes/azure-cost-rows.ts
// The Azure cost writes (`@nimbus-dev/connectors` 0.29.0): Consumption budgets and Azure Advisor
// recommendation suppressions. Owner rulings 2026-12-21: the three budget rows are Wave 4 with a typed
// confirm on the whole budget name; the three Advisor rows are Wave 3 (a postponement or dismissal is
// a suppression Advisor lists and `azure_advisor_recommendation_reactivate` removes, and nothing is
// deleted). The budget create has no reader (nothing exists yet to read) and is never offered to the
// model (`model-offerable.ts`). The preview target of a budget is `{scope}/{name}`, so the owner sees
// WHERE it lives; only the name is typed. Kept out of `cloud-infra.ts`; spread into the one row table
// by `index.ts`.
import {
  azureBudgetReadArgs,
  azureRecommendationReadArgs,
  selectAzureBudget,
  selectAzureRecommendation,
} from "./azure-cost-readers.ts";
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

/** A Wave 4 Azure budget row: a preview, a reader when the budget already exists, and a typed confirm. */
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

/** A Wave 3 Advisor row: a preview and the recommendation's reader; no confirm text can add to its id. */
function advisorRow(
  toolId: string,
  actionType: string,
  preview: ConnectorWritePreviewTemplate,
): ConnectorWriteRow {
  return withBefore(withPreview(row(toolId, actionType, "mesh", 3), preview), {
    tool: "azure_advisor_recommendation_get",
    argKeys: ["id"],
    args: azureRecommendationReadArgs,
    select: selectAzureRecommendation,
  });
}

const BUDGET_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "azure_budget_get",
  args: azureBudgetReadArgs,
  select: selectAzureBudget,
};

const UNCHANGED = "(not set: unchanged)";

export const AZURE_COST_ROWS: readonly ConnectorWriteRow[] = [
  budgetRow(
    "azure_budget_create",
    "azure.budget.create",
    {
      target: "{scope}/{name}",
      summary: "Create Azure budget {name} at {scope}: a limit of {amount}",
      fields: [
        textField("amount", "Limit (in the billing currency)"),
        textField("timeGrain", "Period", "(not set: Monthly)"),
        textField("startDate", "Starts"),
        textField("endDate", "Ends", "(not set: ten years after the start)"),
        textField("alerts", "Alerts"),
      ],
    },
    "create budget {name}",
  ),
  budgetRow(
    "azure_budget_update",
    "azure.budget.update",
    {
      target: "{scope}/{name}",
      summary: "Change Azure budget {name} at {scope}",
      fields: [
        textField("amount", "New limit (in the billing currency)", UNCHANGED),
        textField("timeGrain", "New period", UNCHANGED),
        textField("endDate", "New end date", UNCHANGED),
        textField(
          "alerts",
          "New alerts",
          "(not set: unchanged; if given they replace all of the budget's alerts)",
        ),
      ],
    },
    "update budget {name}",
    { ...BUDGET_READER, argKeys: ["scope", "name", "amount", "timeGrain", "endDate"] },
  ),
  budgetRow(
    "azure_budget_delete",
    "azure.budget.delete",
    {
      target: "{scope}/{name}",
      summary: "Delete Azure budget {name} at {scope}, with its alerts",
      fields: [],
    },
    "delete budget {name}",
    { ...BUDGET_READER, argKeys: ["scope", "name"] },
  ),
  advisorRow("azure_advisor_recommendation_dismiss", "azure.advisor.recommendation.dismiss", {
    target: "{id}",
    summary: "Dismiss Azure Advisor recommendation {id} until it is reactivated",
    fields: [],
  }),
  advisorRow("azure_advisor_recommendation_postpone", "azure.advisor.recommendation.postpone", {
    target: "{id}",
    summary:
      "Postpone Azure Advisor recommendation {id} for {days} days: Advisor hides it until then",
    fields: [textField("days", "Days")],
  }),
  advisorRow("azure_advisor_recommendation_reactivate", "azure.advisor.recommendation.reactivate", {
    target: "{id}",
    summary:
      "Reactivate Azure Advisor recommendation {id}: every postponement and dismissal of it is removed",
    fields: [],
  }),
];
