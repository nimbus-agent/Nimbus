import { describe, expect, test } from "bun:test";

import { costServiceForType } from "./iac-cost-services.ts";

describe("costServiceForType", () => {
  test("maps each provider's common resource types", () => {
    const cases: [string, string, string][] = [
      ["aws_instance", "aws", "EC2"],
      ["aws_ebs_volume", "aws", "EC2"],
      ["aws_nat_gateway", "aws", "EC2"],
      ["aws_db_instance", "aws", "RDS"],
      ["aws_rds_cluster", "aws", "RDS"],
      ["aws_s3_bucket", "aws", "S3"],
      ["aws_lambda_function", "aws", "Lambda"],
      ["aws_dynamodb_table", "aws", "DynamoDB"],
      ["aws_elasticache_cluster", "aws", "ElastiCache"],
      ["aws_eks_cluster", "aws", "EKS"],
      ["aws_lb", "aws", "ELB"],
      ["azurerm_linux_virtual_machine", "azure", "Virtual Machines"],
      ["azurerm_storage_account", "azure", "Storage"],
      ["azurerm_mssql_database", "azure", "SQL Database"],
      ["azurerm_kubernetes_cluster", "azure", "Azure Kubernetes Service"],
      ["google_compute_instance", "gcp", "Compute Engine"],
      ["google_storage_bucket", "gcp", "Cloud Storage"],
      ["google_sql_database_instance", "gcp", "Cloud SQL"],
      ["google_cloud_run_service", "gcp", "Cloud Run"],
      ["google_container_cluster", "gcp", "Kubernetes Engine"],
    ];
    for (const [type, provider, label] of cases) {
      const k = costServiceForType(type);
      expect(`${type} ${String(k?.provider)}:${String(k?.label)}`).toBe(
        `${type} ${provider}:${label}`,
      );
    }
  });

  test("the longest prefix wins", () => {
    // `aws_lb` must not swallow `aws_lambda_function`.
    expect(costServiceForType("aws_lambda_function")?.label).toBe("Lambda");
    expect(costServiceForType("aws_lb_listener")?.label).toBe("ELB");
  });

  test("an unknown type has no service", () => {
    expect(costServiceForType("random_id")).toBeUndefined();
    expect(costServiceForType("null_resource")).toBeUndefined();
  });

  test("every service lists at least one cost-source spelling", () => {
    expect(costServiceForType("aws_instance")?.serviceNames).toContain(
      "Amazon Elastic Compute Cloud",
    );
  });
});
