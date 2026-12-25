import { useCallback, useEffect, useMemo, useState } from "react";
import { useIpcSubscription } from "../../../../hooks/useIpcSubscription";
import { createIpcClient } from "../../../../ipc/client";
import type {
  DataImportProgressPayload,
  ImportPick,
  JsonRpcNotification,
} from "../../../../ipc/types";
import { useNimbusStore } from "../../../../store";
import { type AuthMethod, classifyImportError, looksLikeBip39Word } from "./import-error";

export type ImportStep =
  | "file"
  | "auth"
  | "confirm"
  | "importing"
  | "done"
  | "error-retryable"
  | "error-terminal";

const RELOAD_DELAY_MS = 3000;

/** What `data export` prints: a 256-bit BIP39 seed (`packages/gateway/src/db/recovery-seed.ts`). */
export const SEED_WORD_COUNT = 24;

const emptySeed = (): { id: string; value: string }[] =>
  Array.from({ length: SEED_WORD_COUNT }, () => ({ id: crypto.randomUUID(), value: "" }));

/** The restore itself: picking the file, unlocking it, running `data.import` and what it reports. */
export function useImportRun() {
  const [step, setStep] = useState<ImportStep>("file");
  // The shell keeps the chosen path (S4-F6); the wizard holds only its token and name.
  const [picked, setPicked] = useState<ImportPick | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);
  const [authMethod, setAuthMethod] = useState<AuthMethod>("passphrase");
  const [passphrase, setPassphrase] = useState("");
  const [seedWords, setSeedWords] = useState(emptySeed);
  const [typedConfirm, setTypedConfirm] = useState("");
  const [errorCopy, setErrorCopy] = useState<string | null>(null);
  const [errorDeepLink, setErrorDeepLink] = useState<string | null>(null);
  const [credentialsRestored, setCredentialsRestored] = useState(0);
  const [indexRestart, setIndexRestart] = useState<"restarting" | "manual" | null>(null);
  const [oauthEntriesFlagged, setOauthEntriesFlagged] = useState(0);

  const setImportFlow = useNimbusStore((s) => s.setImportFlow);
  const setImportProgress = useNimbusStore((s) => s.setImportProgress);
  const progress = useNimbusStore((s) => s.importFlow.progress);

  useEffect(() => {
    return () => {
      setPassphrase("");
      setSeedWords(emptySeed());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "data.importProgress") {
        const payload = n.params as DataImportProgressPayload;
        setImportProgress(payload);
      }
    },
    [setImportProgress],
  );
  useIpcSubscription<JsonRpcNotification>("gateway://notification", onNotification);

  const seedValid = useMemo(() => seedWords.every((w) => looksLikeBip39Word(w.value)), [seedWords]);
  const authValid = authMethod === "passphrase" ? passphrase.length > 0 : seedValid;

  const onPickFile = useCallback(async () => {
    setPickError(null);
    try {
      const chosen = await createIpcClient().pickImportBundle();
      if (chosen !== null) {
        setPicked(chosen);
        setStep("auth");
      }
    } catch (err) {
      setPickError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const runImport = useCallback(async () => {
    if (picked === null) return;
    setStep("importing");
    setImportFlow({ status: "running" });
    try {
      const client = createIpcClient();
      const res = await client.dataImport({
        token: picked.token,
        ...(authMethod === "passphrase" ? { passphrase } : {}),
        ...(authMethod === "recoverySeed"
          ? { recoverySeed: seedWords.map((w) => w.value).join(" ") }
          : {}),
      });
      setCredentialsRestored(res.credentialsRestored);
      setIndexRestart(res.indexRestorePending === true ? (res.gatewayRestart ?? "manual") : null);
      setOauthEntriesFlagged(res.oauthEntriesFlagged);
      setImportFlow({ status: "idle" });
      setStep("done");
      setTimeout(() => {
        globalThis.location.reload();
      }, RELOAD_DELAY_MS);
    } catch (err) {
      const classified = classifyImportError(err, authMethod);
      setErrorCopy(classified.copy);
      if (classified.step === "error-terminal") {
        setErrorDeepLink(classified.deepLink);
        setImportFlow({ status: "error", errorKind: "terminal" });
        setStep("error-terminal");
      } else {
        if (classified.errorKind === "rpc_failed") {
          setImportFlow({
            status: "error",
            errorKind: "rpc_failed",
            errorMessage: classified.errorMessage ?? null,
          });
        } else {
          setImportFlow({ status: "error", errorKind: "validation" });
        }
        setStep("error-retryable");
      }
    }
  }, [picked, authMethod, passphrase, seedWords, setImportFlow]);

  return {
    step,
    setStep,
    picked,
    pickError,
    authMethod,
    setAuthMethod,
    passphrase,
    setPassphrase,
    seedWords,
    setSeedWords,
    typedConfirm,
    setTypedConfirm,
    authValid,
    errorCopy,
    errorDeepLink,
    credentialsRestored,
    indexRestart,
    oauthEntriesFlagged,
    progress,
    onPickFile,
    runImport,
  };
}
