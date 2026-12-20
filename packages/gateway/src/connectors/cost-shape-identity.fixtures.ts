/**
 * Identity fixtures for the cost-kit shapes (@nimbus-dev/connectors 0.27). `expected` was produced
 * by the gateway's cost mappers as they read the connectors' RAW output before the change;
 * `newShape` is what the 0.27 connectors return for the same vendor reply. The new mappers must map
 * every `newShape` to exactly its `expected`, so no series key, item id or index item moves.
 * Generated once (2026-12-20); never regenerate `expected` from the new mappers.
 */

export const SYNCED_AT = 1797768000000;

export const VANTAGE_COST_CASES = [
  {
    name: "default-grouping",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / AmazonSNS / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / AmazonSNS / mock_56789",
      seriesHash: "785799e067bf5b79",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
    },
  },
  {
    name: "saved-report",
    scopeId: "rprt_1",
    expected: {
      scopeId: "rprt_1",
      dimensionKind: "account",
      dimensionKey: null,
      dimensionValue: "mock_56789 / aws / AmazonSNS",
      groupings: ["account_id", "provider", "service"],
      seriesKey: "vantage|rprt_1|account||mock_56789 / aws / AmazonSNS",
      seriesHash: "787772c6e14b013b",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "saved-report-raw-tag",
    scopeId: "rprt_1",
    expected: {
      scopeId: "rprt_1",
      dimensionKind: "account",
      dimensionKey: null,
      dimensionValue: "mock_56789 / aws / AmazonSNS / team-a",
      groupings: ["account_id", "provider", "service", "tag"],
      seriesKey: "vantage|rprt_1|account||mock_56789 / aws / AmazonSNS / team-a",
      seriesHash: "55ea29a5d30d145b",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "tag",
          value: "team-a",
        },
      ],
    },
  },
  {
    name: "tags-positional",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / acme / web / mock_56789 / AmazonSNS",
      groupings: ["provider", "tag:owner", "tag:repo", "account_id", "service"],
      seriesKey: "vantage|default|provider||aws / acme / web / mock_56789 / AmazonSNS",
      seriesHash: "6a183d39e3ef3948",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "tag:owner",
          value: "acme",
        },
        {
          name: "tag:repo",
          value: "web",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "tags-longest-key",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "tag",
      dimensionKey: "aws",
      dimensionValue: "x / s1 / mock_56789 / aws / AmazonSNS",
      groupings: [
        "tag:aws",
        "tag:aws:cloudformation:stack-name",
        "account_id",
        "provider",
        "service",
      ],
      seriesKey: "vantage|default|tag|aws|x / s1 / mock_56789 / aws / AmazonSNS",
      seriesHash: "16ee7b3ee3764a63",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "tag:aws",
          value: "x",
        },
        {
          name: "tag:aws:cloudformation:stack-name",
          value: "s1",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "tags-deprecated-single",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "tag",
      dimensionKey: "owner",
      dimensionValue: "acme / __untagged__ / mock_56789 / aws / AmazonSNS",
      groupings: ["tag:owner", "tag:repo", "account_id", "provider", "service"],
      seriesKey: "vantage|default|tag|owner|acme / __untagged__ / mock_56789 / aws / AmazonSNS",
      seriesHash: "6c2d920f4fe48735",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "tag:owner",
          value: "acme",
        },
        {
          name: "tag:repo",
          value: null,
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "missing-tag",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / __untagged__ / mock_56789 / AmazonSNS",
      groupings: ["provider", "tag:owner", "account_id", "service"],
      seriesKey: "vantage|default|provider||aws / __untagged__ / mock_56789 / AmazonSNS",
      seriesHash: "c4bd0f7f3c510875",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "tag:owner",
          value: null,
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "literal-untagged",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "tag",
      dimensionKey: "owner",
      dimensionValue: "%5F_untagged__ / mock_56789 / aws / AmazonSNS",
      groupings: ["tag:owner", "account_id", "provider", "service"],
      seriesKey: "vantage|default|tag|owner|%5F_untagged__ / mock_56789 / aws / AmazonSNS",
      seriesHash: "c2956342ca9fbf42",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "tag:owner",
          value: "__untagged__",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
  {
    name: "long-value",
    scopeId: "rprt_1",
    expected: {
      scopeId: "rprt_1",
      dimensionKind: "account",
      dimensionKey: null,
      dimensionValue:
        "mock_56789 / aws / ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss…df97e7",
      groupings: ["account_id", "provider", "service"],
      seriesKey:
        "vantage|rprt_1|account||mock_56789 / aws / ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss…df97e7",
      seriesHash: "49e763097ffbe8ac",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService:
        "ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value:
            "ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss",
        },
      ],
    },
  },
  {
    name: "escape",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / a%2Fb%25c / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / a%2Fb%25c / mock_56789",
      seriesHash: "a7363ea4d5efa47f",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "a/b%c",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "a/b%c",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
    },
  },
  {
    name: "mixed-currency-lower",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / AmazonSNS / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / AmazonSNS / mock_56789",
      seriesHash: "785799e067bf5b79",
      dayMs: 1685923200000,
      amount: 100,
      currency: "eur",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "eur",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
    },
  },
  {
    name: "mixed-currency-bad",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / AmazonSNS / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / AmazonSNS / mock_56789",
      seriesHash: "785799e067bf5b79",
      dayMs: 1685923200000,
      amount: 100,
      currency: null,
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: null,
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
    },
  },
  {
    name: "exponent-amount",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / AmazonSNS / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / AmazonSNS / mock_56789",
      seriesHash: "785799e067bf5b79",
      dayMs: 1685923200000,
      amount: 1000,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 1000,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
    },
  },
  {
    name: "metric-siblings",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / AmazonSNS / mock_56789",
      groupings: ["provider", "service", "account_id"],
      seriesKey: "vantage|default|provider||aws / AmazonSNS / mock_56789",
      seriesHash: "785799e067bf5b79",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
      ],
      breakdown: {
        total_cost: 5,
        usage_amount: 2,
      },
    },
  },
  {
    name: "tag-ending-cost",
    scopeId: "rprt_1",
    expected: {
      scopeId: "rprt_1",
      dimensionKind: "account",
      dimensionKey: null,
      dimensionValue: "mock_56789 / aws / AmazonSNS / x",
      groupings: ["account_id", "provider", "service", "tag:team_cost"],
      seriesKey: "vantage|rprt_1|account||mock_56789 / aws / AmazonSNS / x",
      seriesHash: "946c8bd7501838ed",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
        {
          name: "tag:team_cost",
          value: "x",
        },
      ],
    },
  },
  {
    name: "no-dimensions",
    scopeId: "rprt_1",
    expected: {
      scopeId: "rprt_1",
      dimensionKind: "other",
      dimensionKey: null,
      dimensionValue: "total",
      groupings: [],
      seriesKey: "vantage|rprt_1|other||total",
      seriesHash: "f8ea1be0de9e653c",
      dayMs: 1685923200000,
      amount: 3,
      currency: "USD",
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2023-06-05",
      amount: 3,
      currency: "USD",
      groups: [],
    },
  },
  {
    name: "extra-field-region",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "provider",
      dimensionKey: null,
      dimensionValue: "aws / mock_56789 / us-east-1 / AmazonSNS",
      groupings: ["provider", "account_id", "region", "service"],
      seriesKey: "vantage|default|provider||aws / mock_56789 / us-east-1 / AmazonSNS",
      seriesHash: "4fa519579a72165b",
      dayMs: 1685923200000,
      amount: 100,
      currency: "USD",
      provider: "aws",
      cloudService: "AmazonSNS",
    },
    newShape: {
      date: "2023-06-05",
      amount: 100,
      currency: "USD",
      groups: [
        {
          name: "provider",
          value: "aws",
        },
        {
          name: "account_id",
          value: "mock_56789",
        },
        {
          name: "region",
          value: "us-east-1",
        },
        {
          name: "service",
          value: "AmazonSNS",
        },
      ],
    },
  },
] as const;

export const VANTAGE_RECOMMENDATION_CASES = [
  {
    name: "full",
    expected: {
      service: "vantage",
      type: "cost_recommendation",
      externalId: "rec_example_1",
      title: "Rightsize an over-provisioned EC2 instance",
      bodyPreview: "Rightsize an over-provisioned EC2 instance",
      url: null,
      canonicalUrl: null,
      modifiedAt: 1793491200000,
      metadata: {
        recommendationType: "aws:ec2:co-rightsizing",
        category: "ec2_compute_optimizer_recommender",
        provider: "aws",
        cloudService: "Amazon EC2",
        providerAccountId: "123456789012",
        estimatedMonthlySavings: 100,
        currency: "USD",
        resourcesAffected: 3,
        createdAtMs: 1793491200000,
        documentationUrl: "https://handbook.vantage.sh/aws/services/ec2-pricing/",
      },
      syncedAt: 1797768000000,
    },
    newShape: {
      id: "rec_example_1",
      provider: "aws",
      accountId: "123456789012",
      service: "Amazon EC2",
      resource: null,
      description: "Rightsize an over-provisioned EC2 instance",
      type: "aws:ec2:co-rightsizing",
      category: "ec2_compute_optimizer_recommender",
      saving: {
        amount: 100,
        period: "month",
        currency: "USD",
      },
      resourcesAffected: 3,
      createdAt: "2026-11-01T00:00:00Z",
      documentationUrl: "https://handbook.vantage.sh/aws/services/ec2-pricing/",
      status: null,
    },
  },
  {
    name: "no-token",
    expected: null,
    newShape: null,
  },
  {
    name: "no-savings-with-currency",
    expected: {
      service: "vantage",
      type: "cost_recommendation",
      externalId: "rec_example_1",
      title: "Rightsize an over-provisioned EC2 instance",
      bodyPreview: "Rightsize an over-provisioned EC2 instance",
      url: null,
      canonicalUrl: null,
      modifiedAt: 1793491200000,
      metadata: {
        recommendationType: "aws:ec2:co-rightsizing",
        category: "ec2_compute_optimizer_recommender",
        provider: "aws",
        cloudService: "Amazon EC2",
        providerAccountId: "123456789012",
        estimatedMonthlySavings: null,
        currency: "USD",
        resourcesAffected: 3,
        createdAtMs: 1793491200000,
        documentationUrl: "https://handbook.vantage.sh/aws/services/ec2-pricing/",
      },
      syncedAt: 1797768000000,
    },
    newShape: {
      id: "rec_example_1",
      provider: "aws",
      accountId: "123456789012",
      service: "Amazon EC2",
      resource: null,
      description: "Rightsize an over-provisioned EC2 instance",
      type: "aws:ec2:co-rightsizing",
      category: "ec2_compute_optimizer_recommender",
      saving: {
        amount: null,
        period: "month",
        currency: "USD",
      },
      resourcesAffected: 3,
      createdAt: "2026-11-01T00:00:00Z",
      documentationUrl: "https://handbook.vantage.sh/aws/services/ec2-pricing/",
      status: null,
    },
  },
  {
    name: "sparse",
    expected: {
      service: "vantage",
      type: "cost_recommendation",
      externalId: "rec_2",
      title: "t",
      bodyPreview: "t",
      url: null,
      canonicalUrl: null,
      modifiedAt: 1797768000000,
      metadata: {
        recommendationType: "t",
        category: null,
        provider: null,
        cloudService: null,
        providerAccountId: null,
        estimatedMonthlySavings: null,
        currency: null,
        resourcesAffected: null,
        createdAtMs: null,
        documentationUrl: null,
      },
      syncedAt: 1797768000000,
    },
    newShape: {
      id: "rec_2",
      provider: null,
      accountId: null,
      service: null,
      resource: null,
      description: null,
      type: "t",
      category: null,
      saving: {
        amount: null,
        period: "month",
        currency: null,
      },
      resourcesAffected: null,
      createdAt: "bad",
      documentationUrl: null,
      status: null,
    },
  },
] as const;

export const K8S_COST_CASES = [
  {
    name: "opencost-namespace",
    service: "opencost",
    aggregate: "namespace",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "namespace",
      dimensionKey: null,
      dimensionValue: "default",
      groupings: ["namespace"],
      seriesKey: "opencost|default|namespace||default",
      seriesHash: "b999ff03caafcd6a",
      dayMs: 1795132800000,
      amount: 2,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 2,
      currency: null,
      groups: [
        {
          name: "namespace",
          value: "default",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
  {
    name: "kubecost-namespace",
    service: "kubecost",
    aggregate: "namespace",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "namespace",
      dimensionKey: null,
      dimensionValue: "default",
      groupings: ["namespace"],
      seriesKey: "kubecost|default|namespace||default",
      seriesHash: "b999ff03caafcd6a",
      dayMs: 1795132800000,
      amount: 2,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 2,
      currency: null,
      groups: [
        {
          name: "namespace",
          value: "default",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
  {
    name: "opencost-controller",
    service: "opencost",
    aggregate: "controller",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "controller",
      dimensionKey: null,
      dimensionValue: "default/deployment:web",
      groupings: ["controller"],
      seriesKey: "opencost|default|controller||default/deployment:web",
      seriesHash: "af39d0d0c4f83365",
      dayMs: 1795132800000,
      amount: 3.25,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 3.25,
      currency: null,
      groups: [
        {
          name: "controller",
          value: "default/deployment:web",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
  {
    name: "kubecost-controller",
    service: "kubecost",
    aggregate: "controller",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "controller",
      dimensionKey: null,
      dimensionValue: "default/deployment:web",
      groupings: ["controller"],
      seriesKey: "kubecost|default|controller||default/deployment:web",
      seriesHash: "af39d0d0c4f83365",
      dayMs: 1795132800000,
      amount: 3.25,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 3.25,
      currency: null,
      groups: [
        {
          name: "controller",
          value: "default/deployment:web",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
  {
    name: "opencost-long-key",
    service: "opencost",
    aggregate: "namespace",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "namespace",
      dimensionKey: null,
      dimensionValue:
        "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn…230b07",
      groupings: ["namespace"],
      seriesKey:
        "opencost|default|namespace||nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn…230b07",
      seriesHash: "4694be378c462697",
      dayMs: 1795132800000,
      amount: 1,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 1,
      currency: null,
      groups: [
        {
          name: "namespace",
          value:
            "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
  {
    name: "kubecost-long-key",
    service: "kubecost",
    aggregate: "namespace",
    scopeId: "default",
    expected: {
      scopeId: "default",
      dimensionKind: "namespace",
      dimensionKey: null,
      dimensionValue:
        "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn…230b07",
      groupings: ["namespace"],
      seriesKey:
        "kubecost|default|namespace||nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn…230b07",
      seriesHash: "4694be378c462697",
      dayMs: 1795132800000,
      amount: 1,
      currency: null,
      provider: null,
      cloudService: null,
    },
    newShape: {
      date: "2026-11-20",
      amount: 1,
      currency: null,
      groups: [
        {
          name: "namespace",
          value:
            "nnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnnn",
        },
      ],
      attributes: {
        start: "2026-11-20T00:00:00Z",
      },
    },
  },
] as const;
