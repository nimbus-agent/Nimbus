import {
  ConfirmStep,
  DeletedStep,
  DeleteErrorStep,
  PickServiceStep,
  PreviewStep,
} from "./DeleteServiceDialog/steps";
import { useDeleteService } from "./DeleteServiceDialog/useDeleteService";
import { WizardDialog } from "./wizard-chrome";

interface DeleteServiceDialogProps {
  readonly onClose: () => void;
}

/** The steps that offer Cancel or Close. */
const CLOSABLE_STEPS: ReadonlySet<string> = new Set(["pick", "done", "error"]);

export function DeleteServiceDialog({ onClose }: DeleteServiceDialogProps) {
  const flow = useDeleteService();
  const { step, setStep, service } = flow;

  return (
    <WizardDialog testId="delete-dialog" onEscape={CLOSABLE_STEPS.has(step) ? onClose : undefined}>
      {step === "pick" && (
        <PickServiceStep
          service={service}
          services={flow.configuredServices}
          onService={flow.setService}
          onClose={onClose}
          onNext={flow.onLoadPreflight}
        />
      )}

      {flow.preflightLoading && step === "pick" && (
        <p data-testid="preflight-loading" className="text-sm text-[var(--color-text-muted)]">
          Calculating…
        </p>
      )}

      {step === "preview" && flow.preflight !== null && (
        <PreviewStep
          service={service}
          preflight={flow.preflight}
          onBack={() => setStep("pick")}
          onProceed={() => setStep("confirming")}
        />
      )}

      {step === "confirming" && (
        <ConfirmStep
          service={service}
          typedName={flow.typedName}
          onTypedName={flow.setTypedName}
          onBack={() => setStep("preview")}
          onConfirm={() => flow.onDelete()}
        />
      )}

      {step === "deleting" && (
        <>
          <h2 className="text-xl font-semibold">Deleting…</h2>
          <p className="text-sm text-[var(--color-text-muted)]">Removing data for {service}.</p>
        </>
      )}

      {step === "done" && flow.result !== null && (
        <DeletedStep service={service} result={flow.result} onClose={onClose} />
      )}

      {step === "error" && <DeleteErrorStep errorMessage={flow.errorMessage} onClose={onClose} />}
    </WizardDialog>
  );
}
