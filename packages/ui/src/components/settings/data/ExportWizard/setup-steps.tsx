/** The backup wizard's steps up to the export: scope, passphrase, destination and overwrite. */

import { WizardActions } from "../wizard-chrome";
import { todayYyyyMmDd } from "./backup-name";
import type { usePassphrase } from "./usePassphrase";

export function ScopeStep({
  includeIndex,
  onIncludeIndex,
  onClose,
  onNext,
}: {
  readonly includeIndex: boolean;
  readonly onIncludeIndex: (value: boolean) => void;
  readonly onClose: () => void;
  readonly onNext: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Backup scope</h2>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={includeIndex}
          onChange={(e) => onIncludeIndex(e.target.checked)}
        />{" "}
        Include search index (.db)
      </label>
      <WizardActions>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          onClick={onNext}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Next
        </button>
      </WizardActions>
    </>
  );
}

export function PassphraseStep({
  form,
  onBack,
  onNext,
}: {
  readonly form: ReturnType<typeof usePassphrase>;
  readonly onBack: () => void;
  readonly onNext: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Choose a passphrase</h2>
      <p className="text-sm text-[var(--color-text-muted)]">
        Encrypts the vault inside your backup. Minimum 12 characters. Strength must be Good or
        higher.
      </p>
      <input
        type="password"
        autoComplete="new-password"
        placeholder="Passphrase"
        value={form.passphrase}
        onChange={(e) => form.setPassphrase(e.target.value)}
        className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
      />
      <input
        type="password"
        autoComplete="new-password"
        placeholder="Confirm passphrase"
        value={form.confirmPassphrase}
        onChange={(e) => form.setConfirmPassphrase(e.target.value)}
        className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
      />
      <div data-testid="zxcvbn-score" className="text-xs">
        Strength: {["Very weak", "Weak", "Fair", "Good", "Strong"][form.score]}
      </div>
      {form.confirmPassphrase !== "" && form.confirmPassphrase !== form.passphrase && (
        <p role="alert" className="text-xs text-[var(--color-danger-text)]">
          The passphrases do not match.
        </p>
      )}
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          disabled={!form.valid}
          onClick={onNext}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          Next
        </button>
      </WizardActions>
    </>
  );
}

export function DestinationStep({
  onBack,
  onPick,
}: {
  readonly onBack: () => void;
  readonly onPick: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Choose destination</h2>
      <p className="text-sm">
        A save dialog will open. The file defaults to{" "}
        <code>nimbus-backup-{todayYyyyMmDd()}.tar.gz</code>.
      </p>
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          onClick={onPick}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Choose file…
        </button>
      </WizardActions>
    </>
  );
}

export function OverwriteStep({
  target,
  onCancel,
  onConfirm,
}: {
  readonly target: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">File already exists</h2>
      <p className="text-sm">
        Overwrite <code>{target}</code>?
      </p>
      <WizardActions>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="px-3 py-1.5 rounded-md bg-[var(--color-danger-fill)] text-white"
        >
          Overwrite
        </button>
      </WizardActions>
    </>
  );
}
