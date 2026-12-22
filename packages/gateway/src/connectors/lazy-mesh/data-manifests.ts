import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { baseManifest } from "./manifest-builder.ts";

// The sandbox policies of the data, BI and ML connectors, spread into `FIRST_PARTY_MANIFESTS`.
// A per-tenant host is added at spawn time (`phase3-data-bi.ts`).

export const DATA_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  dbt: baseManifest("com.nimbus.dbt", {
    network: ["cloud.getdbt.com"],
    filesystem: { read: [], write: [] },
  }),

  metabase: baseManifest("com.nimbus.metabase", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Snowflake (Tier-3, metadata-only). Per-tenant host
  // (${account}.snowflakecomputing.com) is derived at spawn time by
  // phase3AddSnowflakeMcp via manifestWithExtraNetworkHosts.
  snowflake: baseManifest("com.nimbus.snowflake", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Tableau (Tier-3, metadata-only). Per-tenant host (derived from
  // tableau.url) is added at spawn time by phase3AddTableauMcp via
  // manifestWithExtraNetworkHosts.
  tableau: baseManifest("com.nimbus.tableau", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Looker (Tier-3, metadata-only). Per-tenant host (derived from
  // looker.base_url) is added at spawn time by phase3AddLookerMcp via
  // manifestWithExtraNetworkHosts.
  looker: baseManifest("com.nimbus.looker", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  // Power BI (Tier-3, metadata-only). Uses fixed well-known hosts:
  // login.microsoftonline.com for AAD client-credentials token, and
  // api.powerbi.com for the Power BI REST API. No per-tenant host derivation
  // is needed — the static hosts are declared directly in the manifest.
  powerbi: baseManifest("com.nimbus.powerbi", {
    network: ["login.microsoftonline.com", "api.powerbi.com"],
    filesystem: { read: [], write: [] },
  }),

  // Monte Carlo (Tier-3, data-quality observability). Uses a fixed static host
  // api.getmontecarlo.com for the Monte Carlo GraphQL API. An API key pair
  // (api_id + api_token) is passed as headers — no per-tenant host derivation.
  montecarlo: baseManifest("com.nimbus.monte-carlo", {
    network: ["api.getmontecarlo.com"],
    filesystem: { read: [], write: [] },
  }),

  // Bigeye (Tier-3, data-quality observability). Per-tenant host (derived from
  // bigeye.base_url) is added at spawn time by phase3AddBigeyeMcp via
  // manifestWithExtraNetworkHosts — mirrors the Looker/Tableau pattern.
  bigeye: baseManifest("com.nimbus.bigeye", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  superset: baseManifest("com.nimbus.superset", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  databricks: baseManifest("com.nimbus.databricks", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  mlflow: baseManifest("com.nimbus.mlflow", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  elasticsearch: baseManifest("com.nimbus.elasticsearch", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  airflow: baseManifest("com.nimbus.airflow", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  prefect: baseManifest("com.nimbus.prefect", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  dagster: baseManifest("com.nimbus.dagster", {
    network: [],
    filesystem: { read: [], write: [] },
  }),
};
