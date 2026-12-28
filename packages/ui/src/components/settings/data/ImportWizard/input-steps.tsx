/** The restore wizard's steps before the import: the file, how to unlock it and the typed confirmation. */

import { WizardActions } from "../wizard-chrome";
import { looksLikeBip39Word } from "./import-error";
import { SEED_WORD_COUNT, type useImportRun } from "./useImportRun";

const TYPED_CONFIRM_PHRASE = "replace my data";

export function FileStep({
  pickError,
  onClose,
  onPick,
}: {
  readonly pickError: string | null;
  readonly onClose: () => void;
  readonly onPick: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Pick a backup file</h2>
      {pickError !== null && (
        <p
          role="alert"
          data-testid="import-pick-error"
          className="text-sm text-[var(--color-danger)]"
        >
          The file dialog could not open: {pickError}
        </p>
      )}
      <WizardActions>
        <button type="button" onClick={onClose}>
          Cancel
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

export function AuthStep({
  fileName,
  run,
  onBack,
  onNext,
}: {
  readonly fileName: string;
  readonly run: Pick<
    ReturnType<typeof useImportRun>,
    | "authMethod"
    | "setAuthMethod"
    | "passphrase"
    | "setPassphrase"
    | "seedWords"
    | "setSeedWords"
    | "authValid"
  >;
  readonly onBack: () => void;
  readonly onNext: () => void;
}) {
  const {
    authMethod,
    setAuthMethod,
    passphrase,
    setPassphrase,
    seedWords,
    setSeedWords,
    authValid,
  } = run;
  return (
    <>
      <h2 className="text-xl font-semibold">Unlock the backup</h2>
      <p className="text-xs text-[var(--color-text-muted)]">
        File: <code>{fileName}</code>
      </p>
      <fieldset className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="auth-method"
            checked={authMethod === "passphrase"}
            onChange={() => setAuthMethod("passphrase")}
          />{" "}
          Passphrase
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name="auth-method"
            checked={authMethod === "recoverySeed"}
            onChange={() => setAuthMethod("recoverySeed")}
          />{" "}
          Recovery seed ({SEED_WORD_COUNT} words)
        </label>
      </fieldset>
      {authMethod === "passphrase" ? (
        <input
          type="password"
          autoComplete="current-password"
          placeholder="Passphrase"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
        />
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2" data-testid="bip39-grid">
            {seedWords.map((w, i) => (
              <input
                key={w.id}
                type="text"
                aria-label={`Word ${i + 1}`}
                value={w.value}
                onChange={(e) => {
                  const next = [...seedWords];
                  next[i] = { ...w, value: e.target.value.toLowerCase() };
                  setSeedWords(next);
                }}
                className={[
                  "px-2 py-1 border rounded text-sm",
                  w.value.length === 0 || looksLikeBip39Word(w.value)
                    ? "border-[var(--color-border)]"
                    : "border-[var(--color-danger)]",
                ].join(" ")}
              />
            ))}
          </div>
          <p className="text-xs text-[var(--color-text-muted)]">
            Full word validation happens during import — an invalid word surfaces as a decryption
            error you can retry.
          </p>
        </>
      )}
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          disabled={!authValid}
          onClick={onNext}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          Next
        </button>
      </WizardActions>
    </>
  );
}

export function ConfirmStep({
  typedConfirm,
  onTypedConfirm,
  onBack,
  onConfirm,
}: {
  readonly typedConfirm: string;
  readonly onTypedConfirm: (value: string) => void;
  readonly onBack: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">This replaces your current data</h2>
      <p className="text-sm">
        Importing this backup will overwrite your current index and vault. This cannot be undone.
        Type <code>{TYPED_CONFIRM_PHRASE}</code> to proceed.
      </p>
      <input
        type="text"
        value={typedConfirm}
        onChange={(e) => onTypedConfirm(e.target.value)}
        placeholder={TYPED_CONFIRM_PHRASE}
        className="w-full px-2 py-1 border border-[var(--color-border)] rounded"
      />
      <WizardActions>
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          disabled={typedConfirm !== TYPED_CONFIRM_PHRASE}
          onClick={onConfirm}
          className="px-3 py-1.5 rounded-md bg-[var(--color-danger-fill)] text-white disabled:opacity-50"
        >
          Replace my data
        </button>
      </WizardActions>
    </>
  );
}
