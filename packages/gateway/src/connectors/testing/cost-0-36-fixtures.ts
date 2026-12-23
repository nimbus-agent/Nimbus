// Fixtures for the Datadog, CloudHealth and Flexera write tests (connectors 0.36.0): each object as
// its vendor stores it. The replies come from the installed connectors (`installed-cost-connectors.ts`).
export { capture, inverse, picked, readArgs, readerOf, rowOf, shown } from "./cost-row-fixtures.ts";

export const DATADOG_BUDGET = "9c1f2a10-55aa-4c1b-9d63-0a2b7f3e1c44";
export const CLOUDHEALTH_BUDGET = "crn:1234:budget/6f1d2c3b-4a59-4e68-8b7a-1c2d3e4f5a6b";
export const FLEXERA_BUDGET = "bdg_71ac90";
export const ANOMALY = "crn:1234:cost-anomaly/2027-01-04/AmazonEC2";
export const RECOMMENDATION = "rec-0a1b2c";

const ec2 = [{ tag_key: "service", tag_value: "ec2" }];
const s3 = [{ tag_key: "service", tag_value: "s3" }];

export const datadogRaw = (over: Record<string, unknown> = {}) => ({
  id: DATADOG_BUDGET,
  type: "budget",
  attributes: {
    name: "payments",
    metrics_query: "sum:aws.cost.amortized{team:payments} by {service}",
    start_month: 202701,
    end_month: 202702,
    total_amount: 3300,
    entries: [
      { month: 202701, amount: 1000, tag_filters: ec2 },
      { month: 202702, amount: 1200, tag_filters: ec2 },
      { month: 202701, amount: 500, tag_filters: s3 },
      { month: 202702, amount: 600, tag_filters: s3 },
    ],
    ...over,
  },
});

const YEAR = Array.from({ length: 12 }, (_, i) => `2027-${String(i + 1).padStart(2, "0")}`);

export const cloudhealthRaw = (over: Record<string, unknown> = {}) => ({
  id: CLOUDHEALTH_BUDGET,
  cloud: "AWS",
  name: "platform 2027",
  useAmortization: false,
  isActive: true,
  fiscalStart: "2027-01",
  fiscalEnd: "2027-12",
  type: "TOTAL",
  useRollover: false,
  data: YEAR.map((period, i) => ({ period, amount: 1000 + i })),
  ...over,
});

/** The same budget split by one perspective, over two of its groups. */
export const cloudhealthSplitRaw = () =>
  cloudhealthRaw({
    type: "CATEGORIZED",
    data: ["g1", "g2"].flatMap((perspectiveGroupId, g) =>
      YEAR.map((period, i) => ({
        period,
        amount: 100 * (g + 1) + i,
        perspectiveId: "p9",
        perspectiveGroupId,
      })),
    ),
  });

export const flexeraRaw = (over: Record<string, unknown> = {}) => ({
  id: FLEXERA_BUDGET,
  name: "data platform",
  metric: "cost_amortized_unblended_adj",
  dimensions: ["vendor", "service"],
  yearMonths: ["2027-01", "2027-02"],
  segments: [
    { dimensionValues: ["AWS", "AmazonEC2"], budgetAmounts: [1000, 0], forecastAmounts: [900, 5] },
    { dimensionValues: ["AWS", "AmazonS3"], budgetAmounts: [300, 350] },
  ],
  ...over,
});

export const recommendationRaw = (over: Record<string, unknown> = {}) => ({
  id: RECOMMENDATION,
  vendor: "AWS",
  accountID: "123456789012",
  accountName: "prod",
  service: "AmazonEC2",
  resourceID: "i-0abc123",
  recommendation: "Resize an underused instance",
  type: "Usage Reduction",
  savings: 212.4,
  status: "active",
  ...over,
});

export const anomalyRaw = (over: Record<string, unknown> = {}) => ({
  id: ANOMALY,
  accountId: "123456789012",
  accountName: "prod",
  cloud: "aws",
  startDate: "2027-01-04",
  endDate: null,
  duration: -1,
  cost: 900.5,
  costImpact: 412.25,
  costImpactPercentage: 84,
  status: "active",
  dimensions: [{ name: "Service", value: "AmazonEC2" }],
  costAnomalyFeedback: [{ feedback: "NO", createdAt: "2027-01-05T10:00:00Z" }],
  ...over,
});
