import { useState } from "react";
import { ExportErrorStep, SeedFirstTimeStep, SeedReminderStep } from "./ExportWizard/result-steps";
import {
  DestinationStep,
  OverwriteStep,
  PassphraseStep,
  ScopeStep,
} from "./ExportWizard/setup-steps";
import { useExportRun } from "./ExportWizard/useExportRun";
import { usePassphrase } from "./ExportWizard/usePassphrase";
import { useSeedClipboard } from "./ExportWizard/useSeedClipboard";
import { WizardDialog, WizardProgress } from "./wizard-chrome";

interface ExportWizardProps {
  readonly onClose: () => void;
}

/** The steps whose Cancel or Close closes the wizard. */
const CLOSABLE_STEPS: ReadonlySet<string> = new Set(["scope", "seed-reminder", "error"]);

export function ExportWizard({ onClose }: ExportWizardProps) {
  const [includeIndex, setIncludeIndex] = useState(true);
  const form = usePassphrase();
  const [seedChecked, setSeedChecked] = useState(false);
  const run = useExportRun(form.passphrase, includeIndex);
  const { countdownMs, onCopySeed } = useSeedClipboard(run.result);
  const { step, setStep, result, progress } = run;

  /** Escape does what the step's own Cancel or Close does, and nothing on a step without one. */
  function escapeOf(): (() => void) | undefined {
    if (step === "overwrite-confirm") return () => setStep("destination");
    if (step === "seed-first-time") return seedChecked ? onClose : undefined;
    return CLOSABLE_STEPS.has(step) ? onClose : undefined;
  }

  return (
    <WizardDialog testId="export-wizard" onEscape={escapeOf()}>
      {step === "scope" && (
        <ScopeStep
          includeIndex={includeIndex}
          onIncludeIndex={setIncludeIndex}
          onClose={onClose}
          onNext={() => setStep("passphrase")}
        />
      )}

      {step === "passphrase" && (
        <PassphraseStep
          form={form}
          onBack={() => setStep("scope")}
          onNext={() => setStep("destination")}
        />
      )}

      {step === "destination" && (
        <DestinationStep onBack={() => setStep("passphrase")} onPick={run.onPickDestination} />
      )}

      {step === "overwrite-confirm" && run.overwriteTarget !== null && (
        <OverwriteStep
          target={run.overwriteTarget}
          onCancel={() => setStep("destination")}
          onConfirm={run.onOverwriteConfirm}
        />
      )}

      {step === "exporting" && (
        <>
          <h2 className="text-xl font-semibold">Creating backup…</h2>
          <WizardProgress
            testIdPrefix="export"
            done={progress?.bytesWritten}
            total={progress?.totalBytes}
            stage={progress?.stage}
          />
        </>
      )}

      {step === "seed-first-time" && result !== null && (
        <SeedFirstTimeStep
          result={result}
          countdownMs={countdownMs}
          seedChecked={seedChecked}
          onSeedChecked={setSeedChecked}
          onCopy={onCopySeed}
          onClose={onClose}
        />
      )}

      {step === "seed-reminder" && <SeedReminderStep result={result} onClose={onClose} />}

      {step === "error" && (
        <ExportErrorStep
          errorMessage={run.errorMessage}
          destPath={run.destPath}
          onClose={onClose}
        />
      )}
    </WizardDialog>
  );
}
