import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { baseManifest } from "./manifest-builder.ts";

// The sandbox policies of the cloud connectors, which exec the vendor CLI or call its API,
// spread into `FIRST_PARTY_MANIFESTS`. A regional host is added at spawn time (`phase3-cloud.ts`).

export const CLOUD_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  aws: baseManifest("com.nimbus.aws", {
    network: [
      "sts.amazonaws.com",
      "iam.amazonaws.com",
      "s3.amazonaws.com",
      "ec2.amazonaws.com",
      "cloudfront.amazonaws.com",
    ],
    filesystem: { read: [], write: [] },
  }),
  azure: baseManifest("com.nimbus.azure", {
    network: ["management.azure.com", "login.microsoftonline.com"],
    filesystem: { read: [], write: [] },
  }),
  // Execs `gcloud run` and `gcloud container`. The per-region Cloud Run host is added at spawn
  // from `gcp.region`; a tool call naming another region is a Linux wildcard
  // (FIRST_PARTY_WILDCARD_HOSTS). macOS enforces only ports, so 443 reaches it there.
  gcp: baseManifest("com.nimbus.gcp", {
    network: [
      "cloudresourcemanager.googleapis.com",
      "oauth2.googleapis.com",
      "run.googleapis.com",
      "container.googleapis.com",
      "serviceusage.googleapis.com",
    ],
    filesystem: { read: [], write: [] },
  }),
  // BigQuery (Tier-3, metadata-only). Execs `gcloud` to mint an access token, then
  // calls the BigQuery REST metadata endpoints. Mirrors the gcp manifest's empty
  // filesystem shape (the sandbox permits exec of the wrapped command itself).
  bigquery: baseManifest("com.nimbus.bigquery", {
    network: ["bigquery.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
  // Athena (Tier-3, metadata-only). Execs the `aws` CLI (which talks to the
  // regional `athena.<region>.amazonaws.com` endpoint + sts.amazonaws.com for
  // credential resolution). The Athena regional host is a concrete RFC-1123
  // hostname added per-region at spawn via manifestWithExtraNetworkHosts (the
  // RFC-1123 validator rejects the `athena.*.amazonaws.com` wildcard, like
  // Salesforce's per-tenant host). Mirrors the aws manifest's empty filesystem
  // shape (the sandbox permits exec of the wrapped `aws` command itself).
  athena: baseManifest("com.nimbus.athena", {
    network: ["sts.amazonaws.com"],
    filesystem: { read: [], write: [] },
  }),
  // CloudWatch (Tier-3, metadata-only). Execs the `aws` CLI (which talks to the
  // regional `logs.<region>.amazonaws.com` endpoint + sts.amazonaws.com for
  // credential resolution). The regional Logs host is a concrete RFC-1123 hostname
  // added per-region at spawn via manifestWithExtraNetworkHosts (the validator
  // rejects the `logs.*.amazonaws.com` wildcard, like Athena). Mirrors the aws
  // manifest's empty filesystem shape (the sandbox permits exec of the wrapped
  // `aws` command itself).
  cloudwatch: baseManifest("com.nimbus.cloudwatch", {
    network: ["sts.amazonaws.com"],
    filesystem: { read: [], write: [] },
  }),
  // SageMaker (Tier-3, metadata-only). Execs the `aws` CLI (which talks to the
  // regional `api.sagemaker.<region>.amazonaws.com` endpoint + sts.amazonaws.com
  // for credential resolution). The regional SageMaker host is a concrete RFC-1123
  // hostname added per-region at spawn via manifestWithExtraNetworkHosts (the
  // validator rejects the `api.sagemaker.*.amazonaws.com` wildcard, like Athena).
  // Mirrors the aws manifest's empty filesystem shape (the sandbox permits exec of
  // the wrapped `aws` command itself).
  sagemaker: baseManifest("com.nimbus.sagemaker", {
    network: ["sts.amazonaws.com"],
    filesystem: { read: [], write: [] },
  }),
  // Cloud Logging (Tier-3, metadata-only). Execs the `gcloud` CLI, which talks to
  // the Cloud Logging API to list routing SINK config metadata (NEVER log entries).
  // Mirrors the bigquery manifest's GCP network shape (logging.googleapis.com for
  // the API, oauth2/www.googleapis.com for credential resolution + discovery) and
  // the empty filesystem shape (the sandbox permits exec of the wrapped command).
  cloud_logging: baseManifest("com.nimbus.cloud-logging", {
    network: ["logging.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
  // Vertex AI (Tier-3, metadata-only). Execs the `gcloud` CLI, which talks to the
  // regional `<region>-aiplatform.googleapis.com` endpoint to list Vertex AI model
  // REGISTRY metadata (NEVER inference / predictions). The per-region host is a
  // concrete RFC-1123 hostname added at spawn via manifestWithExtraNetworkHosts (the
  // validator rejects a `*-aiplatform.googleapis.com` wildcard, like Athena's regional
  // host). The base aiplatform.googleapis.com host + oauth2/www.googleapis.com cover
  // credential resolution + discovery. Empty filesystem shape (the sandbox permits
  // exec of the wrapped `gcloud` command itself).
  vertex_ai: baseManifest("com.nimbus.vertex-ai", {
    network: ["aiplatform.googleapis.com", "oauth2.googleapis.com", "www.googleapis.com"],
    filesystem: { read: [], write: [] },
  }),
};
