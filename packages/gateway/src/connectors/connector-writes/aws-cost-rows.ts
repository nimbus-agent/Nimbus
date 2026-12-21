// packages/gateway/src/connectors/connector-writes/aws-cost-rows.ts
// The AWS cost writes (`@nimbus-dev/connectors` 0.28.0): budgets, Cost Explorer anomaly monitors and
// subscriptions, and cost-allocation tag statuses. Owner rulings 2026-12-21: every row is Wave 4 with
// a typed confirm on the whole name or ARN, except the tag update, which is Wave 3 (its only input
// is a list of `{key, status}`, so no confirm text can be built from it; a status change deletes
// nothing and reaches cost data only from AWS's next refresh). The three creates have no reader
// (nothing exists yet to read) and are never offered to the model (`model-offerable.ts`). Kept out
// of `cloud-infra.ts`; spread into the one row table by `index.ts`.
import {
  AWS_TAG_GUARD,
  awsBudgetReadArgs,
  awsCostListReadArgs,
  awsTagListReadArgs,
  selectAwsAnomalyMonitor,
  selectAwsAnomalySubscription,
  selectAwsBudget,
  selectAwsTagStatuses,
} from "./aws-cost-readers.ts";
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

/** A Wave 4 AWS cost row: a preview, a reader when the target already exists, and a typed confirm. */
function costRow(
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
  tool: "aws_budget_get",
  args: awsBudgetReadArgs,
  select: selectAwsBudget,
};

const MONITOR_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "aws_cost_anomaly_monitor_list",
  args: awsCostListReadArgs("monitorArn"),
  select: selectAwsAnomalyMonitor,
};

const SUBSCRIPTION_READER: Omit<BeforeStateReader, "argKeys"> = {
  tool: "aws_cost_anomaly_subscription_list",
  args: awsCostListReadArgs("subscriptionArn"),
  select: selectAwsAnomalySubscription,
};

const NO_ALERTS = "(not set: no alerts)";
const UNCHANGED = "(not set: unchanged)";
/** A new threshold replaces the old one whole (the connector writes one expression). */
const THRESHOLD_UNSET =
  "(not set: unchanged if neither threshold part is given, else removed: a new threshold replaces the old one whole)";

export const AWS_COST_ROWS: readonly ConnectorWriteRow[] = [
  costRow(
    "aws_budget_create",
    "aws.budget.create",
    {
      target: "{name}",
      summary: "Create AWS budget {name}: a limit of {amount} {currency}",
      fields: [
        textField("amount", "Limit"),
        textField("currency", "Currency"),
        textField("timeUnit", "Period", "(not set: MONTHLY)"),
        textField("alerts", "Alerts", NO_ALERTS),
      ],
    },
    "create budget {name}",
  ),
  costRow(
    "aws_budget_update",
    "aws.budget.update",
    {
      target: "{name}",
      summary: "Change AWS budget {name}",
      fields: [
        textField("amount", "New limit (in the budget's currency)", UNCHANGED),
        textField("timeUnit", "New period", UNCHANGED),
      ],
    },
    "update budget {name}",
    { ...BUDGET_READER, argKeys: ["name", "amount", "timeUnit"] },
  ),
  costRow(
    "aws_budget_delete",
    "aws.budget.delete",
    {
      target: "{name}",
      summary: "Delete AWS budget {name}, with its alerts and their subscribers",
      fields: [],
    },
    "delete budget {name}",
    { ...BUDGET_READER, argKeys: ["name"] },
  ),
  costRow(
    "aws_cost_anomaly_monitor_create",
    "aws.cost.anomaly_monitor.create",
    {
      target: "{name}",
      summary: "Create Cost Explorer anomaly monitor {name}",
      fields: [
        textField("dimension", "Dimension", "(not set: a custom monitor over linked accounts)"),
        textField("key", "Tag or cost category key", "(not set)"),
        textField("linkedAccounts", "Linked accounts", "(not set: an AWS-managed monitor)"),
      ],
    },
    "create monitor {name}",
  ),
  costRow(
    "aws_cost_anomaly_monitor_update",
    "aws.cost.anomaly_monitor.update",
    {
      target: "{monitorArn}",
      summary: "Rename Cost Explorer anomaly monitor {monitorArn} to {name}",
      fields: [textField("name", "New name")],
    },
    "rename monitor {monitorArn}",
    { ...MONITOR_READER, argKeys: ["monitorArn", "name"] },
  ),
  costRow(
    "aws_cost_anomaly_monitor_delete",
    "aws.cost.anomaly_monitor.delete",
    {
      target: "{monitorArn}",
      summary: "Delete Cost Explorer anomaly monitor {monitorArn}",
      fields: [],
    },
    "delete monitor {monitorArn}",
    { ...MONITOR_READER, argKeys: ["monitorArn"] },
  ),
  costRow(
    "aws_cost_anomaly_subscription_create",
    "aws.cost.anomaly_subscription.create",
    {
      target: "{name}",
      summary: "Subscribe {name} to {frequency} Cost Explorer anomaly alerts",
      fields: [
        textField("monitorArns", "Monitors"),
        textField("emails", "Emails", "(not set)"),
        textField("snsTopicArn", "SNS topic", "(not set)"),
        textField("thresholdAbsolute", "Alert at an impact of at least", "(not set)"),
        textField(
          "thresholdPercent",
          "Alert at an impact of at least (% of expected)",
          "(not set)",
        ),
      ],
    },
    "subscribe {name}",
  ),
  costRow(
    "aws_cost_anomaly_subscription_update",
    "aws.cost.anomaly_subscription.update",
    {
      target: "{subscriptionArn}",
      summary: "Change Cost Explorer anomaly subscription {subscriptionArn}",
      fields: [
        textField("name", "New name", UNCHANGED),
        textField("frequency", "New frequency", UNCHANGED),
        textField("monitorArns", "New monitors", UNCHANGED),
        textField("emails", "New emails", UNCHANGED),
        textField("snsTopicArn", "New SNS topic", UNCHANGED),
        textField("thresholdAbsolute", "New threshold (amount)", THRESHOLD_UNSET),
        textField("thresholdPercent", "New threshold (% of expected)", THRESHOLD_UNSET),
      ],
    },
    "update subscription {subscriptionArn}",
    { ...SUBSCRIPTION_READER, argKeys: ["subscriptionArn", "name", "frequency"] },
  ),
  costRow(
    "aws_cost_anomaly_subscription_delete",
    "aws.cost.anomaly_subscription.delete",
    {
      target: "{subscriptionArn}",
      summary: "Delete Cost Explorer anomaly subscription {subscriptionArn}",
      fields: [],
    },
    "delete subscription {subscriptionArn}",
    { ...SUBSCRIPTION_READER, argKeys: ["subscriptionArn"] },
  ),
  withBefore(
    withPreview(
      row("aws_cost_allocation_tag_update", "aws.cost.allocation_tag.update", "mesh", 3),
      {
        target: "cost-allocation tags",
        summary: "Set the status of AWS cost-allocation tag keys",
        fields: [textField("tags", "Keys and their new status")],
      },
    ),
    {
      tool: "aws_cost_allocation_tag_list",
      argKeys: ["tags"],
      args: awsTagListReadArgs,
      guard: AWS_TAG_GUARD,
      select: selectAwsTagStatuses,
    },
  ),
];
