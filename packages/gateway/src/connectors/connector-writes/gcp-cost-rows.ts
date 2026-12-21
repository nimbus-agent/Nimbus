// packages/gateway/src/connectors/connector-writes/gcp-cost-rows.ts
// The GCP cost writes (`@nimbus-dev/connectors` 0.30.0): Cloud Billing budgets and Recommender
// recommendation states. Owner rulings 2026-12-21: the three budget rows are Wave 4 with a typed
// confirm on the budget's whole resource name (`billingAccounts/<account>/budgets/<id>`; the id is
// Google's, so no tail of it names the budget) or, for the create, on its display name, since Google
// assigns the name. The four marks are Wave 3: a mark changes only the recommendation's state, never
// a resource, and Recommender has no way back to ACTIVE (`gcp-cost-reversibility.ts`). The budget
// create has no reader (nothing exists yet to read) and is never offered to the model
// (`model-offerable.ts`). Kept out of `cloud-infra.ts`; spread into the one row table by `index.ts`.
import {
  gcpBudgetReadArgs,
  gcpRecommendationReadArgs,
  selectGcpBudget,
  selectGcpRecommendation,
} from "./gcp-cost-readers.ts";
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

/** A Wave 4 GCP budget row: a preview, a reader when the budget already exists, and a typed confirm. */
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

/** A Wave 3 mark row: a preview and the recommendation's reader, showing the state it moves to. */
function markRow(
  toolId: string,
  actionType: string,
  state: string,
  meaning: string,
  fields: ConnectorWritePreviewTemplate["fields"],
): ConnectorWriteRow {
  return withBefore(
    withPreview(row(toolId, actionType, "mesh", 3), {
      target: "{recommendation}",
      summary: `Mark GCP recommendation {recommendation} ${state} (${meaning}); it cannot be set back to ACTIVE`,
      fields,
    }),
    {
      tool: "gcp_recommendation_get",
      argKeys: ["recommendation"],
      args: gcpRecommendationReadArgs,
      select: selectGcpRecommendation(state),
    },
  );
}

const BUDGET_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "gcp_budget_get",
  args: gcpBudgetReadArgs,
  select: selectGcpBudget,
};

const UNCHANGED = "(not set: unchanged)";
const METADATA = textField("stateMetadata", "Stored with the state", "(not set)");

export const GCP_COST_ROWS: readonly ConnectorWriteRow[] = [
  budgetRow(
    "gcp_budget_create",
    "gcp.budget.create",
    {
      target: "billingAccounts/{billingAccountId}",
      summary: "Create GCP budget {displayName} on billing account {billingAccountId}",
      fields: [
        textField("amount", "Limit", "(not set: last period's spend, if lastPeriodAmount is set)"),
        textField("currency", "Currency", "(not set: the billing account's)"),
        textField("lastPeriodAmount", "Limit is last period's spend", "(not set)"),
        textField("calendarPeriod", "Period", "(not set: MONTH, unless a custom period is set)"),
        textField("customPeriod", "Custom period", "(not set)"),
        textField("projectNumbers", "Projects", "(not set: every project on the account)"),
        textField("thresholds", "Alert thresholds"),
        textField("notificationChannels", "Notification channels", "(not set)"),
      ],
    },
    "create budget {displayName}",
  ),
  budgetRow(
    "gcp_budget_update",
    "gcp.budget.update",
    {
      target: "{budget}",
      summary: "Change GCP budget {budget}",
      fields: [
        textField("displayName", "New display name", UNCHANGED),
        textField("amount", "New limit", UNCHANGED),
        textField("currency", "Currency of the new limit", "(not set: the budget's)"),
        textField(
          "thresholds",
          "New alert thresholds",
          "(not set: unchanged; if given they replace all of the budget's thresholds)",
        ),
        textField(
          "notificationChannels",
          "New notification channels",
          "(not set: unchanged; [] removes them)",
        ),
      ],
    },
    "update budget {budget}",
    { ...BUDGET_READER, argKeys: ["budget", "displayName", "amount"] },
  ),
  budgetRow(
    "gcp_budget_delete",
    "gcp.budget.delete",
    {
      target: "{budget}",
      summary: "Delete GCP budget {budget}, with its thresholds and notifications",
      fields: [],
    },
    "delete budget {budget}",
    { ...BUDGET_READER, argKeys: ["budget"] },
  ),
  markRow(
    "gcp_recommendation_mark_claimed",
    "gcp.recommendation.mark_claimed",
    "CLAIMED",
    "you are acting on it",
    [METADATA],
  ),
  markRow(
    "gcp_recommendation_mark_succeeded",
    "gcp.recommendation.mark_succeeded",
    "SUCCEEDED",
    "it was applied",
    [METADATA],
  ),
  markRow(
    "gcp_recommendation_mark_failed",
    "gcp.recommendation.mark_failed",
    "FAILED",
    "applying it failed",
    [METADATA],
  ),
  markRow(
    "gcp_recommendation_mark_dismissed",
    "gcp.recommendation.mark_dismissed",
    "DISMISSED",
    "it will not be acted on",
    [],
  ),
];
