/** What the backup wizard shows once the export ran: the recovery seed, the reminder or the failure. */

import type { DataExportResult } from "../../../../ipc/types";
import { WizardActions } from "../wizard-chrome";

/**
 * macOS Vault recovery (#2348): the secrets the gateway left out because this build cannot read
 * them, by key name only, with the remedy. The CLI prints the same warning after its export.
 */
function SkippedSecretsNotice({ keys }: { readonly keys: readonly string[] }) {
  if (keys.length === 0) return null;
  return (
    <div
      role="alert"
      data-testid="export-skipped-unreadable"
      className="p-3 rounded border border-[var(--color-danger)] text-sm space-y-1"
    >
      <p className="font-semibold">
        {keys.length === 1
          ? "1 secret was left out of this backup"
          : `${String(keys.length)} secrets were left out of this backup`}{" "}
        because this build of Nimbus cannot read them:
      </p>
      <p>
        <code>{keys.join(", ")}</code>
      </p>
      <p>
        Run <code>nimbus doctor</code> for the command that replaces each one, then export again.
      </p>
    </div>
  );
}

/** A backup holds credentials, the audit log and the index; nothing else says that the settings stay behind. */
function SettingsNotice() {
  return (
    <p className="text-sm text-[var(--color-text-muted)]">
      Your settings are not in this backup. To move them too, copy <code>nimbus.toml</code> and any{" "}
      <code>nimbus.&lt;profile&gt;.toml</code> from the Nimbus settings folder.
    </p>
  );
}

export function SeedFirstTimeStep({
  result,
  countdownMs,
  seedChecked,
  onSeedChecked,
  onCopy,
  onClose,
}: {
  readonly result: DataExportResult;
  readonly countdownMs: number | null;
  readonly seedChecked: boolean;
  readonly onSeedChecked: (checked: boolean) => void;
  readonly onCopy: () => void;
  readonly onClose: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Save your recovery seed</h2>
      <p className="text-sm font-semibold text-[var(--color-danger)]">
        Nimbus cannot recover this seed for you if you lose it.
      </p>
      <SkippedSecretsNotice keys={result.skippedUnreadable} />
      <SettingsNotice />
      <pre
        data-testid="recovery-seed"
        className="p-3 bg-[var(--color-bg-subtle)] rounded text-sm whitespace-pre-wrap"
      >
        {result.recoverySeed}
      </pre>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onCopy}
          className="px-2 py-1 rounded border border-[var(--color-border)] text-sm"
        >
          Copy
        </button>
        {countdownMs !== null && (
          <span data-testid="clipboard-countdown" className="text-xs">
            Clipboard clears in 0:{String(Math.ceil(countdownMs / 1000)).padStart(2, "0")}
          </span>
        )}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={seedChecked}
          onChange={(e) => onSeedChecked(e.target.checked)}
        />{" "}
        I have stored this seed somewhere safe.
      </label>
      <WizardActions>
        <button
          type="button"
          disabled={!seedChecked}
          onClick={onClose}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
        >
          Done
        </button>
      </WizardActions>
    </>
  );
}

export function SeedReminderStep({
  result,
  onClose,
}: {
  readonly result: DataExportResult | null;
  readonly onClose: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Backup saved</h2>
      <p className="text-sm">
        Your recovery seed hasn't changed — keep your saved copy somewhere safe.
      </p>
      {result !== null && <SkippedSecretsNotice keys={result.skippedUnreadable} />}
      <SettingsNotice />
      <WizardActions>
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Done
        </button>
      </WizardActions>
    </>
  );
}

export function ExportErrorStep({
  errorMessage,
  destPath,
  onClose,
}: {
  readonly errorMessage: string | null;
  readonly destPath: string | null;
  readonly onClose: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Export failed</h2>
      <p className="text-sm">
        {errorMessage}
        {destPath !== null && (
          <>
            {" "}
            A partial file may exist at <code>{destPath}</code> — delete it before retrying.
          </>
        )}
      </p>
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
