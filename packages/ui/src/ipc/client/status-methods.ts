/** Connectors, index metrics, the gateway version, profiles and telemetry. */

import { isRecord } from "../../lib/json-object.ts";
import { toConnectorStatuses } from "../connector-status";
import type {
  ConnectorStatus,
  DiagVersionResult,
  IndexMetrics,
  ProfileListResult,
  TelemetryStatus,
} from "../types";
import type { NimbusIpcClient } from "./client-types";

export const statusMethods: Pick<
  NimbusIpcClient,
  | "connectorListStatus"
  | "indexMetrics"
  | "connectorSetConfig"
  | "diagGetVersion"
  | "profileList"
  | "profileCreate"
  | "profileSwitch"
  | "profileDelete"
  | "telemetryGetStatus"
  | "telemetrySetEnabled"
> &
  ThisType<NimbusIpcClient> = {
  async connectorListStatus(): Promise<ConnectorStatus[]> {
    const res = await this.call<unknown>("connector.listStatus", {});
    if (!Array.isArray(res)) throw new Error("connector.listStatus: expected array");
    return toConnectorStatuses(res);
  },
  async indexMetrics(): Promise<IndexMetrics> {
    const res = await this.call<unknown>("index.metrics", {});
    if (!isRecord(res)) throw new Error("index.metrics: expected object");
    return res as unknown as IndexMetrics;
  },
  async connectorSetConfig(service, patch) {
    const params: Record<string, unknown> = { serviceId: service };
    if (patch.intervalMs !== undefined) params.intervalMs = patch.intervalMs;
    if (patch.depth !== undefined) params.depth = patch.depth;
    if (patch.enabled !== undefined) params.enabled = patch.enabled;
    return await this.call("connector.setConfig", params);
  },
  async diagGetVersion(): Promise<DiagVersionResult> {
    const res = await this.call<unknown>("diag.getVersion", {});
    if (typeof res !== "object" || res === null)
      throw new Error("diag.getVersion: expected object");
    return res as DiagVersionResult;
  },
  async profileList(): Promise<ProfileListResult> {
    const res = await this.call<unknown>("profile.list", {});
    if (typeof res !== "object" || res === null) throw new Error("profile.list: expected object");
    return res as ProfileListResult;
  },
  async profileCreate(name: string): Promise<{ name: string }> {
    return await this.call<{ name: string }>("profile.create", { name });
  },
  async profileSwitch(name: string): Promise<{ active: string }> {
    return await this.call<{ active: string }>("profile.switch", { name });
  },
  async profileDelete(name: string): Promise<{ deleted: string }> {
    return await this.call<{ deleted: string }>("profile.delete", { name });
  },
  async telemetryGetStatus(): Promise<TelemetryStatus> {
    const res = await this.call<unknown>("telemetry.getStatus", {});
    if (typeof res !== "object" || res === null)
      throw new Error("telemetry.getStatus: expected object");
    return res as TelemetryStatus;
  },
  async telemetrySetEnabled(enabled: boolean): Promise<{ enabled: boolean }> {
    return await this.call<{ enabled: boolean }>("telemetry.setEnabled", { enabled });
  },
};
