import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { exists } from "@tauri-apps/plugin-fs";
import { useCallback, useEffect, useRef, useState } from "react";
import { useIpcSubscription } from "../../../../hooks/useIpcSubscription";
import { createIpcClient } from "../../../../ipc/client";
import type {
  DataExportProgressPayload,
  DataExportResult,
  JsonRpcNotification,
} from "../../../../ipc/types";
import { useNimbusStore } from "../../../../store";
import { todayYyyyMmDd } from "./backup-name";

export type ExportStep =
  | "scope"
  | "passphrase"
  | "destination"
  | "overwrite-confirm"
  | "exporting"
  | "seed-first-time"
  | "seed-reminder"
  | "done"
  | "error";

/** Choosing the destination and running `data.export`, with the step each outcome leads to. */
export function useExportRun(passphrase: string, includeIndex: boolean) {
  const [step, setStep] = useState<ExportStep>("scope");
  const [destPath, setDestPath] = useState<string | null>(null);
  const [overwriteTarget, setOverwriteTarget] = useState<string | null>(null);
  const [result, setResult] = useState<DataExportResult | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const setExportFlow = useNimbusStore((s) => s.setExportFlow);
  const setExportProgress = useNimbusStore((s) => s.setExportProgress);
  const progress = useNimbusStore((s) => s.exportFlow.progress);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "data.exportProgress") {
        const payload = n.params as DataExportProgressPayload;
        setExportProgress(payload);
      }
    },
    [setExportProgress],
  );
  useIpcSubscription<JsonRpcNotification>("gateway://notification", onNotification);

  const runExport = useCallback(
    async (output: string) => {
      setStep("exporting");
      setExportFlow({ status: "running" });
      try {
        const res = await createIpcClient().dataExport({
          output,
          passphrase,
          includeIndex,
        });
        setResult(res);
        setExportFlow({ status: "idle" });
        setStep(res.recoverySeedGenerated ? "seed-first-time" : "seed-reminder");
      } catch (err) {
        setErrorMessage((err as Error).message);
        setExportFlow({
          status: "error",
          errorKind: "rpc_failed",
          errorMessage: (err as Error).message,
        });
        setStep("error");
      }
    },
    [passphrase, includeIndex, setExportFlow],
  );

  const runExportRef = useRef(runExport);
  useEffect(() => {
    runExportRef.current = runExport;
  }, [runExport]);

  // The 12.7.3 Windows smoke pass: `exists` was refused (the capability lacked `fs:allow-exists`;
  // the save dialog scopes the fs plugin to the picked file only) and the rejection was dropped,
  // so Save did nothing. A failure here now shows the error step.
  const onPickDestination = useCallback(async () => {
    const defaultPath = `nimbus-backup-${todayYyyyMmDd()}.tar.gz`;
    let picked: string | null;
    let conflict: boolean;
    try {
      picked = await saveDialog({
        defaultPath,
        filters: [{ name: "Nimbus backup", extensions: ["tar.gz"] }],
      });
      if (picked === null) return;
      conflict = await exists(picked);
    } catch (err) {
      setErrorMessage(`Could not use the chosen file: ${String((err as Error).message ?? err)}`);
      setStep("error");
      return;
    }
    if (conflict) {
      setOverwriteTarget(picked);
      setStep("overwrite-confirm");
    } else {
      setDestPath(picked);
      runExportRef.current(picked).catch(() => undefined);
    }
  }, []);

  const onOverwriteConfirm = useCallback(() => {
    if (overwriteTarget === null) return;
    setDestPath(overwriteTarget);
    runExportRef.current(overwriteTarget).catch(() => undefined);
  }, [overwriteTarget]);

  return {
    step,
    setStep,
    destPath,
    overwriteTarget,
    result,
    errorMessage,
    progress,
    onPickDestination,
    onOverwriteConfirm,
  };
}
