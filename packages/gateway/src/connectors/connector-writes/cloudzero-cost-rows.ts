// packages/gateway/src/connectors/connector-writes/cloudzero-cost-rows.ts
// The CloudZero writes (`@nimbus-dev/connectors` 0.33.0). Owner rulings 2026-12-22:
// - the three budget rows are set up as the Vantage and Kubecost ones: Wave 4 with a typed confirm,
//   an update or delete on the budget's WHOLE id (CloudZero issues it, so no tail of it names the
//   budget) and the create on its name, since CloudZero issues the id only once the budget exists.
//   The update and delete are read first by `cloudzero_budget_get`; the create has no reader
//   (nothing exists yet to read) and is never offered to the model (`model-offerable.ts`);
// - the insight and recommendation status writes are Wave 3, as the Azure Advisor and GCP
//   recommendation rows: offered to the model, read first by `cloudzero_insight_get` /
//   `cloudzero_recommendation_get`, and undone by the same tool with the status read before
//   (`cloudzero-cost-reversibility.ts`).
// Kept out of `cloud-infra.ts`; spread into the one row table by `index.ts`.

import {
  cloudzeroBudgetReadArgs,
  cloudzeroInsightReadArgs,
  cloudzeroRecommendationReadArgs,
  selectCloudzeroBudget,
  selectCloudzeroInsight,
  selectCloudzeroRecommendation,
} from "./cloudzero-cost-readers.ts";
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

/** A Wave 4 CloudZero budget row: a preview, a reader when the budget already exists, and a typed confirm. */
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

/** A Wave 3 CloudZero status row: a preview and the object's reader, showing the status it moves to. */
function statusRow(
  toolId: string,
  actionType: string,
  preview: ConnectorWritePreviewTemplate,
  before: BeforeStateReader,
): ConnectorWriteRow {
  return withBefore(withPreview(row(toolId, actionType, "mesh", 3), preview), before);
}

const BUDGET_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "cloudzero_budget_get",
  args: cloudzeroBudgetReadArgs,
  select: selectCloudzeroBudget,
};

const UNCHANGED = "(not set: unchanged)";
const ALERTS_REACH =
  "an enabled alert emails and messages the view's alert recipients at that percent of the month's limit";

export const CLOUDZERO_COST_ROWS: readonly ConnectorWriteRow[] = [
  budgetRow(
    "cloudzero_budget_create",
    "cloudzero.budget.create",
    {
      target: "{name}",
      summary: "Create CloudZero budget {name} on view {viewId}",
      fields: [
        textField("monthlyLimits", "Monthly limits (whole units of the billing currency)"),
        textField("alerts", `Alerts (${ALERTS_REACH})`, "(not set: none)"),
      ],
    },
    "create budget {name}",
  ),
  budgetRow(
    "cloudzero_budget_update",
    "cloudzero.budget.update",
    {
      target: "{budgetId}",
      summary: "Change CloudZero budget {budgetId}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField("viewId", "Move to view (its recipients then get the alerts)", UNCHANGED),
        textField(
          "monthlyLimits",
          "Monthly limits to set",
          "(not set: unchanged; if given, each month replaces the stored one and every other stays)",
        ),
        textField(
          "alerts",
          "Alerts to set",
          "(not set: unchanged; if given, each percent replaces the stored one and every other stays)",
        ),
      ],
    },
    "update budget {budgetId}",
    { ...BUDGET_READER, argKeys: ["budgetId", "name", "viewId", "monthlyLimits", "alerts"] },
  ),
  budgetRow(
    "cloudzero_budget_delete",
    "cloudzero.budget.delete",
    {
      target: "{budgetId}",
      summary: "Delete CloudZero budget {budgetId}: CloudZero cannot restore it",
      fields: [],
    },
    "delete budget {budgetId}",
    { ...BUDGET_READER, argKeys: ["budgetId"] },
  ),
  statusRow(
    "cloudzero_insight_update",
    "cloudzero.insight.update",
    {
      target: "{insightId}",
      summary:
        "Set CloudZero insight {insightId} to {status}: the organization's status, seen by everyone in CloudZero",
      fields: [],
    },
    {
      tool: "cloudzero_insight_get",
      argKeys: ["insightId", "status"],
      args: cloudzeroInsightReadArgs,
      select: selectCloudzeroInsight,
    },
  ),
  statusRow(
    "cloudzero_recommendation_update",
    "cloudzero.recommendation.update",
    {
      target: "{recommendationId}",
      summary:
        "Set CloudZero recommendation {recommendationId} to {status}: the organization's status, seen by everyone in CloudZero",
      fields: [textField("reason", "Reason (kept in CloudZero's activity log)", "(not set)")],
    },
    {
      tool: "cloudzero_recommendation_get",
      argKeys: ["recommendationId", "status"],
      args: cloudzeroRecommendationReadArgs,
      select: selectCloudzeroRecommendation,
    },
  ),
];
