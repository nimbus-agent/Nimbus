// Phase 8 S5b: which cloud service a Terraform resource type spends money in, so the apply approval
// can show the owner's own history for that service. A static table, longest prefix wins. Each
// service lists every spelling the cost sources use for it (Cost Explorer, CUR product codes, FOCUS
// `ServiceName`, the Azure and GCP billing exports), matched case-insensitively against
// `cost_line.service_name` with the same provider. A type that is not here has no history.

export type CostProvider = "aws" | "azure" | "gcp";

export type CostServiceKey = {
  readonly provider: CostProvider;
  /** What the owner reads in the approval. */
  readonly label: string;
  readonly serviceNames: readonly string[];
};

const EC2: CostServiceKey = {
  provider: "aws",
  label: "EC2",
  serviceNames: [
    "Amazon Elastic Compute Cloud",
    "Amazon Elastic Compute Cloud - Compute",
    "EC2 - Other",
    "AmazonEC2",
  ],
};
const RDS: CostServiceKey = {
  provider: "aws",
  label: "RDS",
  serviceNames: ["Amazon Relational Database Service", "AmazonRDS"],
};
const S3: CostServiceKey = {
  provider: "aws",
  label: "S3",
  serviceNames: ["Amazon Simple Storage Service", "Amazon S3", "AmazonS3"],
};
const LAMBDA: CostServiceKey = {
  provider: "aws",
  label: "Lambda",
  serviceNames: ["AWS Lambda", "AWSLambda"],
};
const DYNAMODB: CostServiceKey = {
  provider: "aws",
  label: "DynamoDB",
  serviceNames: ["Amazon DynamoDB", "AmazonDynamoDB"],
};
const ELASTICACHE: CostServiceKey = {
  provider: "aws",
  label: "ElastiCache",
  serviceNames: ["Amazon ElastiCache", "AmazonElastiCache"],
};
const EKS: CostServiceKey = {
  provider: "aws",
  label: "EKS",
  serviceNames: [
    "Amazon Elastic Container Service for Kubernetes",
    "Amazon Elastic Kubernetes Service",
    "AmazonEKS",
  ],
};
const ELB: CostServiceKey = {
  provider: "aws",
  label: "ELB",
  serviceNames: ["Elastic Load Balancing", "AWSELB", "Amazon Elastic Load Balancing"],
};
const AZ_VM: CostServiceKey = {
  provider: "azure",
  label: "Virtual Machines",
  serviceNames: ["Virtual Machines"],
};
const AZ_STORAGE: CostServiceKey = {
  provider: "azure",
  label: "Storage",
  serviceNames: ["Storage"],
};
const AZ_SQL: CostServiceKey = {
  provider: "azure",
  label: "SQL Database",
  serviceNames: ["SQL Database", "Azure SQL Database"],
};
const AZ_AKS: CostServiceKey = {
  provider: "azure",
  label: "Azure Kubernetes Service",
  serviceNames: ["Azure Kubernetes Service"],
};
const GCE: CostServiceKey = {
  provider: "gcp",
  label: "Compute Engine",
  serviceNames: ["Compute Engine"],
};
const GCS: CostServiceKey = {
  provider: "gcp",
  label: "Cloud Storage",
  serviceNames: ["Cloud Storage"],
};
const GSQL: CostServiceKey = { provider: "gcp", label: "Cloud SQL", serviceNames: ["Cloud SQL"] };
const GRUN: CostServiceKey = { provider: "gcp", label: "Cloud Run", serviceNames: ["Cloud Run"] };
const GKE: CostServiceKey = {
  provider: "gcp",
  label: "Kubernetes Engine",
  serviceNames: ["Kubernetes Engine"],
};

/** `[type prefix, service]`; a prefix matches the type itself or `<prefix>…`. Longest prefix wins. */
const PREFIXES: readonly (readonly [string, CostServiceKey])[] = [
  ["aws_instance", EC2],
  ["aws_ebs_", EC2],
  ["aws_eip", EC2],
  ["aws_nat_gateway", EC2],
  ["aws_launch_template", EC2],
  ["aws_autoscaling_", EC2],
  ["aws_db_", RDS],
  ["aws_rds_", RDS],
  ["aws_s3_", S3],
  ["aws_lambda_", LAMBDA],
  ["aws_dynamodb_", DYNAMODB],
  ["aws_elasticache_", ELASTICACHE],
  ["aws_eks_", EKS],
  ["aws_lb", ELB],
  ["aws_alb", ELB],
  ["aws_elb", ELB],
  ["azurerm_linux_virtual_machine", AZ_VM],
  ["azurerm_windows_virtual_machine", AZ_VM],
  ["azurerm_virtual_machine", AZ_VM],
  ["azurerm_managed_disk", AZ_STORAGE],
  ["azurerm_storage_", AZ_STORAGE],
  ["azurerm_mssql_", AZ_SQL],
  ["azurerm_sql_", AZ_SQL],
  ["azurerm_kubernetes_cluster", AZ_AKS],
  ["google_compute_", GCE],
  ["google_storage_", GCS],
  ["google_sql_", GSQL],
  ["google_cloud_run_", GRUN],
  ["google_container_", GKE],
];

/** The table longest prefix first, so the first match is the longest (no overlap check per call). */
const BY_LENGTH: readonly (readonly [string, CostServiceKey])[] = [...PREFIXES].sort(
  (a, b) => b[0].length - a[0].length,
);

export function costServiceForType(terraformType: string): CostServiceKey | undefined {
  return BY_LENGTH.find(([prefix]) => terraformType.startsWith(prefix))?.[1];
}
