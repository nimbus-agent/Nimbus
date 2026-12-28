import { AuthStep, ConfirmStep, FileStep } from "./ImportWizard/input-steps";
import { DoneStep, RetryableErrorStep, TerminalErrorStep } from "./ImportWizard/result-steps";
import { useImportRun } from "./ImportWizard/useImportRun";
import { WizardDialog, WizardProgress } from "./wizard-chrome";

interface ImportWizardProps {
  readonly onClose: () => void;
}

/** The steps that offer Cancel or Close. */
const CLOSABLE_STEPS: ReadonlySet<string> = new Set(["file", "error-retryable", "error-terminal"]);

export function ImportWizard({ onClose }: ImportWizardProps) {
  const run = useImportRun();
  const { step, setStep, picked, progress } = run;

  return (
    <WizardDialog testId="import-wizard" onEscape={CLOSABLE_STEPS.has(step) ? onClose : undefined}>
      {step === "file" && (
        <FileStep pickError={run.pickError} onClose={onClose} onPick={run.onPickFile} />
      )}

      {step === "auth" && picked !== null && (
        <AuthStep
          fileName={picked.name}
          run={run}
          onBack={() => setStep("file")}
          onNext={() => setStep("confirm")}
        />
      )}

      {step === "confirm" && (
        <ConfirmStep
          typedConfirm={run.typedConfirm}
          onTypedConfirm={run.setTypedConfirm}
          onBack={() => setStep("auth")}
          onConfirm={() => run.runImport()}
        />
      )}

      {step === "importing" && (
        <>
          <h2 className="text-xl font-semibold">Restoring backup…</h2>
          <WizardProgress
            testIdPrefix="import"
            done={progress?.bytesRead}
            total={progress?.totalBytes}
            stage={progress?.stage}
          />
        </>
      )}

      {step === "done" && (
        <DoneStep
          credentialsRestored={run.credentialsRestored}
          oauthEntriesFlagged={run.oauthEntriesFlagged}
          indexRestart={run.indexRestart}
          onReload={() => globalThis.location.reload()}
        />
      )}

      {step === "error-retryable" && (
        <RetryableErrorStep
          errorCopy={run.errorCopy}
          onClose={onClose}
          onRetry={() => setStep("auth")}
        />
      )}

      {step === "error-terminal" && (
        <TerminalErrorStep
          errorCopy={run.errorCopy}
          errorDeepLink={run.errorDeepLink}
          onClose={onClose}
        />
      )}
    </WizardDialog>
  );
}
