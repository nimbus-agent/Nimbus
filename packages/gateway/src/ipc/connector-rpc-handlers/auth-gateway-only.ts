// The `connector.auth` handlers of the connectors the gateway syncs itself, each in its own
// file: Backstage (Phase 8 S1c), Statsig (S2b) and
// Snowflake key-pair auth for usage attribution (S4b), CloudHealth and Flexera One (S5a-4), and
// Cloud Carbon Footprint (S5a-1), Climatiq (S5a-2), monday.com, Azure DevOps and Prometheus. One map, so `auth.ts` takes one entry.

import { connectorAuthAzureDevops } from "./auth-azure-devops.ts";
import { connectorAuthBackstage } from "./auth-backstage.ts";
import { connectorAuthCcf } from "./auth-ccf.ts";
import { connectorAuthClimatiq } from "./auth-climatiq.ts";
import { connectorAuthCloudhealth } from "./auth-cloudhealth.ts";
import { connectorAuthFlexera } from "./auth-flexera.ts";
import { connectorAuthMonday } from "./auth-monday.ts";
import { connectorAuthPrometheus } from "./auth-prometheus.ts";
import { connectorAuthSnowflake } from "./auth-snowflake.ts";
import { connectorAuthStatsig } from "./auth-statsig.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

export const GATEWAY_ONLY_AUTH_HANDLERS: {
  readonly backstage: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly statsig: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly snowflake: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly cloudhealth: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly flexera: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly cloud_carbon_footprint: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly climatiq: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly monday: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly azure_devops: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
  readonly prometheus: (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;
} = {
  backstage: connectorAuthBackstage,
  statsig: connectorAuthStatsig,
  snowflake: connectorAuthSnowflake,
  cloudhealth: connectorAuthCloudhealth,
  flexera: connectorAuthFlexera,
  cloud_carbon_footprint: connectorAuthCcf,
  climatiq: connectorAuthClimatiq,
  monday: connectorAuthMonday,
  azure_devops: connectorAuthAzureDevops,
  prometheus: connectorAuthPrometheus,
};
