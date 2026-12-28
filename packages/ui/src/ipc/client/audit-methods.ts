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
    const all: AuditExportRow[] = [];
    let afterId = 0;
    for (;;) {
      const page = await this.call<unknown>("audit.export", { afterId });
      const { rows, nextAfterId } = (page ?? {}) as { rows?: unknown; nextAfterId?: unknown };
      if (!Array.isArray(rows)) throw new Error("audit.export: expected a page of rows");
      for (const row of rows as AuditExportRow[]) all.push(row);
      if (nextAfterId === null) return all;
      if (typeof nextAfterId !== "number" || nextAfterId <= afterId) {
        throw new Error("audit.export: the page does not go on");
      }
      afterId = nextAfterId;
    }
  },
};
