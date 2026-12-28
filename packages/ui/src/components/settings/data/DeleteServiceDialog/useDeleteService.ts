import { useCallback, useEffect, useState } from "react";
import { createIpcClient } from "../../../../ipc/client";
import type { DataDeleteResult, DeletePreflightResult } from "../../../../ipc/types";
import { useNimbusStore } from "../../../../store";

export type DeleteStep = "pick" | "preview" | "confirming" | "deleting" | "done" | "error";

/** Picking a configured service, reading what deleting it removes, and `data.delete`. */
export function useDeleteService() {
  const [step, setStep] = useState<DeleteStep>("pick");
  const [service, setService] = useState<string>("");
  const [preflight, setPreflight] = useState<DeletePreflightResult | null>(null);
  const [typedName, setTypedName] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [result, setResult] = useState<DataDeleteResult | null>(null);

  const connectors = useNimbusStore((s) => s.connectorsList) ?? [];
  const setDeleteFlow = useNimbusStore((s) => s.setDeleteFlow);

  // Only services the owner set up: `connector.listStatus` has a row for every known connector,
  // and the 2026-12-12 Windows smoke pass found all ~120 listed, `not_configured` ones included.
  const configuredServices = connectors
    .filter((c) => c.health !== "not_configured")
    .map((c) => c.service);

  useEffect(() => {
    if (configuredServices.length > 0 && service === "") {
      setService(configuredServices[0] as string);
    }
  }, [configuredServices, service]);

  const onLoadPreflight = useCallback(async () => {
    if (service === "") return;
    setPreflightLoading(true);
    try {
      const res = await createIpcClient().dataGetDeletePreflight({ service });
      setPreflight(res);
      setStep("preview");
    } catch (err) {
      setErrorMessage((err as Error).message);
      setStep("error");
    } finally {
      setPreflightLoading(false);
    }
  }, [service]);

  const onDelete = useCallback(async () => {
    setStep("deleting");
    setDeleteFlow({ status: "running", service });
    try {
      const res = await createIpcClient().dataDelete({ service, dryRun: false });
      setResult(res);
      setDeleteFlow({ status: "idle" });
      setStep("done");
    } catch (err) {
      setErrorMessage((err as Error).message);
      setDeleteFlow({
        status: "error",
        errorKind: "rpc_failed",
        errorMessage: (err as Error).message,
        service,
      });
      setStep("error");
    }
  }, [service, setDeleteFlow]);

  return {
    step,
    setStep,
    service,
    setService,
    configuredServices,
    preflight,
    preflightLoading,
    typedName,
    setTypedName,
    result,
    errorMessage,
    onLoadPreflight,
    onDelete,
  };
}
