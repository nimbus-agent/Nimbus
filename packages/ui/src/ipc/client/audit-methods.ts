/** The audit log reads and export. */

import type { AuditEntry, AuditExportRow, AuditSummary, AuditVerifyResult } from "../types";
import type { NimbusIpcClient } from "./client-types";

export const auditMethods: Pick<
  NimbusIpcClient,
  "auditList" | "auditGetSummary" | "auditVerify" | "auditExport"
> &
  ThisType<NimbusIpcClient> = {
  async auditList(limit = 25): Promise<AuditEntry[]> {
    const res = await this.call<unknown>("audit.list", { limit });
    if (!Array.isArray(res)) throw new Error("audit.list: expected array");
    return res as AuditEntry[];
  },
  async auditGetSummary(): Promise<AuditSummary> {
    const res = await this.call<unknown>("audit.getSummary", {});
    if (typeof res !== "object" || res === null)
      throw new Error("audit.getSummary: expected object");
    return res as AuditSummary;
  },
  async auditVerify(full = false): Promise<AuditVerifyResult> {
    const res = await this.call<unknown>("audit.verify", { full });
    if (typeof res !== "object" || res === null) throw new Error("audit.verify: expected object");
    return res as AuditVerifyResult;
  },
  async auditExport(): Promise<ReadonlyArray<AuditExportRow>> {
    const res = await this.call<unknown>("audit.export", {});
    if (!Array.isArray(res)) throw new Error("audit.export: expected array");
    return res as ReadonlyArray<AuditExportRow>;
  },
};
