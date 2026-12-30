import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { useCallback, useState } from "react";
import { createIpcClient } from "../../../ipc/client";
import type { AuditExportRow, AuditVerifyResult } from "../../../ipc/types";
import { useNimbusStore } from "../../../store";
import { rowsToCsv, toDisplayRow } from "./audit-row-utils";

export interface ToastState {
  readonly kind: "success" | "error" | "info";
  readonly text: string;
}

function brokenText(result: AuditVerifyResult): string {
  const reason = result.reason === undefined ? "" : `: ${result.reason}`;
  if (result.firstBreakAtId === undefined && (result.gaps ?? []).length > 0) {
    return `Chain NOT PROVEN${reason}, a fault of versions up to 12.27.0. The other ${result.verifiedRows} rows are unbroken; whether entries are missing there cannot be proved.`;
  }
  return `Chain BROKEN at id ${result.firstBreakAtId ?? "unknown"}${reason}`;
}

/** Verifying the whole chain and exporting it to a file, with what each reports. */
export function useAuditActions() {
  const setInFlight = useNimbusStore((s) => s.setAuditActionInFlight);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const onVerify = useCallback(async () => {
    setInFlight(true);
    setToast({ kind: "info", text: "Verifying audit chain…" });
    try {
      const result: AuditVerifyResult = await createIpcClient().auditVerify(true);
      if (result.ok) {
        setToast({
          kind: "success",
          text: `Chain verified — ${result.verifiedRows} rows through id ${result.lastVerifiedId}.`,
        });
      } else {
        setToast({ kind: "error", text: brokenText(result) });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setToast({ kind: "error", text: `Verify failed: ${msg}` });
    } finally {
      setInFlight(false);
    }
  }, [setInFlight]);

  const onExport = useCallback(async () => {
    setInFlight(true);
    setExportError(null);
    try {
      const path = await save({
        title: "Export audit log",
        defaultPath: `audit-${Date.now()}.json`,
        filters: [
          { name: "JSON", extensions: ["json"] },
          { name: "CSV", extensions: ["csv"] },
        ],
      });
      if (path === null) return;
      const rows: ReadonlyArray<AuditExportRow> = await createIpcClient().auditExport();
      const isCsv = path.toLowerCase().endsWith(".csv");
      const contents = isCsv ? rowsToCsv(rows) : JSON.stringify(rows.map(toDisplayRow), null, 2);
      await writeTextFile(path, contents);
      setToast({ kind: "success", text: `Exported ${rows.length} rows to ${path}` });
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    } finally {
      setInFlight(false);
    }
  }, [setInFlight]);

  return { toast, setToast, exportError, setExportError, onVerify, onExport };
}
