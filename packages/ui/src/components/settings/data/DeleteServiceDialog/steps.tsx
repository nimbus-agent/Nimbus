/** What each step of the delete-service dialog shows. */

import type { DataDeleteResult, DeletePreflightResult } from "../../../../ipc/types";
import { WizardActions } from "../wizard-chrome";

export function PickServiceStep({
  service,
  services,
  onService,
  onClose,
  onNext,
}: {
  readonly service: string;
  readonly services: readonly string[];
  readonly onService: (service: string) => void;
  readonly onClose: () => void;
  readonly onNext: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Delete service data</h2>
      <p className="text-sm text-[var(--color-text-muted)]">
        Pick a configured service to permanently delete all its items, embeddings, and vault
        credentials.
      </p>
      <select
        aria-label="Service"
        value={service}
        onChange={(e) => onService(e.target.value)}
        disabled={services.length === 0}
        className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
      >
        {services.length === 0 && <option value="">No services configured</option>}
        {services.map((sv) => (
          <option key={sv} value={sv}>
            {sv}
          </option>
        ))}
      </select>
      <WizardActions>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          disabled={service === ""}
          onClick={onNext}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          Next
        </button>
      </WizardActions>
    </>
  );
}

export function PreviewStep({
  service,
  preflight,
  onBack,
  onProceed,
}: {
  readonly service: string;
  readonly preflight: DeletePreflightResult;
  readonly onBack: () => void;
  readonly onProceed: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">
        Confirm deletion of <code>{service}</code>
      </h2>
      <ul className="text-sm list-disc pl-5 space-y-1">
        <li>
          Deletes <strong>{preflight.itemCount}</strong> items
        </li>
        <li>
          Deletes <strong>{preflight.embeddingCount}</strong> embeddings
        </li>
        <li>
          Deletes <strong>{preflight.vaultKeyCount}</strong> vault keys
        </li>
        {(preflight.blameLineCount ?? 0) > 0 && (
          <li data-testid="preflight-blame-lines">
            Deletes <strong>{preflight.blameLineCount}</strong> blame lines (rebuilt on the next
            sync)
          </li>
        )}
        {(preflight.peopleCount ?? 0) > 0 && (
          <li data-testid="preflight-people">
            Deletes <strong>{preflight.peopleCount}</strong> records of people known only through
            this service
          </li>
        )}
      </ul>
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          onClick={onProceed}
          className="px-3 py-1.5 rounded-md bg-[var(--color-danger-fill)] text-white"
        >
          Proceed
        </button>
      </WizardActions>
    </>
  );
}

export function ConfirmStep({
  service,
  typedName,
  onTypedName,
  onBack,
  onConfirm,
}: {
  readonly service: string;
  readonly typedName: string;
  readonly onTypedName: (value: string) => void;
  readonly onBack: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Type to confirm</h2>
      <p className="text-sm">
        Type the service id <code>{service}</code> exactly to confirm. This comparison is
        case-sensitive.
      </p>
      <input
        type="text"
        value={typedName}
        onChange={(e) => onTypedName(e.target.value)}
        placeholder={service}
        className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
      />
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          disabled={typedName !== service}
          onClick={onConfirm}
          className="px-3 py-1.5 rounded-md bg-[var(--color-danger-fill)] text-white disabled:opacity-50"
        >
          Delete
        </button>
      </WizardActions>
    </>
  );
}

export function DeletedStep({
  service,
  result,
  onClose,
}: {
  readonly service: string;
  readonly result: DataDeleteResult;
  readonly onClose: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Deleted</h2>
      <p className="text-sm">
        {result.deleted ? (
          <>
            Deleted {result.preflight.itemsToDelete} items
            {(result.preflight.blameLinesToDelete ?? 0) > 0 &&
              ` and ${String(result.preflight.blameLinesToDelete)} blame lines`}{" "}
            from <code>{service}</code>.
          </>
        ) : (
          <>Nothing was deleted (server returned `deleted: false`).</>
        )}
      </p>
      <WizardActions>
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Close
        </button>
      </WizardActions>
    </>
  );
}

export function DeleteErrorStep({
  errorMessage,
  onClose,
}: {
  readonly errorMessage: string | null;
  readonly onClose: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Delete failed</h2>
      <p className="text-sm">{errorMessage ?? "Delete failed — data unchanged."}</p>
      <WizardActions>
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-md border border-[var(--color-border)]"
        >
          Close
        </button>
      </WizardActions>
    </>
  );
}
