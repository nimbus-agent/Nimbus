// Phase 8 S5c final review: Infracost prices an AWS resource without an ARN in its provider's region, read from
// `configuration.provider_config`. The scrubber keeps that region, and only that, as a validated literal.
import { describe, expect, test } from "bun:test";
import { scrubPlanForPricing } from "./iac-plan-scrub.ts";

function scrub(plan: unknown): Record<string, unknown> {
  const out = scrubPlanForPricing(JSON.stringify(plan));
  if (out === null) throw new Error("refused");
  return JSON.parse(out) as Record<string, unknown>;
}

const providerConfig = (cfg: Record<string, unknown>, variables?: Record<string, unknown>) => ({
  format_version: "1.2",
  ...(variables === undefined ? {} : { variables }),
  configuration: { provider_config: cfg, root_module: { resources: [] } },
});

describe("provider region survives the scrub", () => {
  test("a literal region is kept with the provider's identity; credentials are not", () => {
    const out = scrub(
      providerConfig({
        aws: {
          name: "aws",
          full_name: "registry.terraform.io/hashicorp/aws",
          expressions: {
            region: { constant_value: "eu-west-1" },
            access_key: { constant_value: "literal-access-key-value" },
            secret_key: { references: ["var.secret"] },
          },
        },
      }),
    );
    expect((out["configuration"] as Record<string, unknown>)["provider_config"]).toEqual({
      aws: {
        name: "aws",
        full_name: "registry.terraform.io/hashicorp/aws",
        expressions: { region: { constant_value: "eu-west-1" } },
      },
    });
    expect(JSON.stringify(out)).not.toContain("literal-access-key-value");
    expect(JSON.stringify(out)).not.toContain("var.secret");
  });

  test("a var. region is resolved from the plan's variables; the variables block stays dropped", () => {
    const out = scrub(
      providerConfig(
        {
          "aws.west": {
            name: "aws",
            alias: "west",
            expressions: { region: { references: ["var.region"] } },
          },
        },
        { region: { value: "us-west-2" }, password: { value: "hunter2" } },
      ),
    );
    expect(out["variables"]).toBeUndefined();
    expect((out["configuration"] as Record<string, unknown>)["provider_config"]).toEqual({
      "aws.west": {
        name: "aws",
        alias: "west",
        expressions: { region: { constant_value: "us-west-2" } },
      },
    });
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  test("a Google zone is kept; a value that is not region-shaped is dropped", () => {
    const out = scrub(
      providerConfig({
        google: { name: "google", expressions: { zone: { constant_value: "europe-west1-b" } } },
        aws: { name: "aws", expressions: { region: { constant_value: "s3cr3t value" } } },
        bad: { name: "x y", expressions: { region: { references: ["var.nope"] } } },
      }),
    );
    expect((out["configuration"] as Record<string, unknown>)["provider_config"]).toEqual({
      google: { name: "google", expressions: { zone: { constant_value: "europe-west1-b" } } },
      aws: { name: "aws", expressions: {} },
      bad: { expressions: {} },
    });
  });

  test("a non-object provider_config is refused", () => {
    expect(scrubPlanForPricing(JSON.stringify(providerConfig("x" as never)))).toBeNull();
  });
});

test("CodeRabbit: a child-module provider's var. region is not resolved from the root variables", () => {
  const out = scrub(
    providerConfig(
      {
        "module.eu:aws": {
          name: "aws",
          module_address: "module.eu",
          expressions: { region: { references: ["var.region"] } },
        },
      },
      { region: { value: "us-east-1" } },
    ),
  );
  expect((out["configuration"] as Record<string, unknown>)["provider_config"]).toEqual({
    "module.eu:aws": { name: "aws", module_address: "module.eu", expressions: {} },
  });
});
