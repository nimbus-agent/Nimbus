/** What the restore wizard shows once the import ran. */

import { useNavigate } from "react-router";
import { WizardActions } from "../wizard-chrome";

export function DoneStep({
  credentialsRestored,
  oauthEntriesFlagged,
  indexRestart,
  onReload,
}: {
  readonly credentialsRestored: number;
  readonly oauthEntriesFlagged: number;
  readonly indexRestart: "restarting" | "manual" | null;
  /** The page still shows the data from before the restore; it waits for this, so the text can be read. */
  readonly onReload: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Restore complete</h2>
      <p className="text-sm">
        Restored {credentialsRestored} credential{credentialsRestored === 1 ? "" : "s"}.
      </p>
      <p className="text-sm">
        Settings are not part of a backup: copy <code>nimbus.toml</code> and any{" "}
        <code>nimbus.&lt;profile&gt;.toml</code> from the old install.
      </p>
      {oauthEntriesFlagged > 0 && (
        <p className="text-sm text-[var(--color-warn-fg)]">
          {oauthEntriesFlagged} OAuth connector{oauthEntriesFlagged === 1 ? "" : "s"} need
          re-authorization.
        </p>
      )}
      {indexRestart === "restarting" && (
        <p className="text-sm">The gateway is restarting to load the backup's index.</p>
      )}
      {indexRestart === "manual" && (
        <p className="text-sm text-[var(--color-warn-fg)]">
          The backup's index loads when the gateway next starts. Quit Nimbus from the tray and open
          it again (or run <code>nimbus stop</code>, then <code>nimbus start</code>).
        </p>
      )}
      <WizardActions>
        <button
          type="button"
          onClick={onReload}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Reload Nimbus
        </button>
      </WizardActions>
    </>
  );
}

export function RetryableErrorStep({
  errorCopy,
  onClose,
  onRetry,
}: {
  readonly errorCopy: string | null;
  readonly onClose: () => void;
  readonly onRetry: () => void;
}) {
  return (
    <>
      <h2 className="text-xl font-semibold">Restore failed</h2>
      <p className="text-sm">{errorCopy}</p>
      <WizardActions>
        <button type="button" onClick={onClose}>
          Close
        </button>
        <button
          type="button"
          onClick={onRetry}
          className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
        >
          Retry
        </button>
      </WizardActions>
    </>
  );
}

export function TerminalErrorStep({
  errorCopy,
  errorDeepLink,
  onClose,
}: {
  readonly errorCopy: string | null;
  readonly errorDeepLink: string | null;
  readonly onClose: () => void;
}) {
  const navigate = useNavigate();
  return (
    <>
      <h2 className="text-xl font-semibold">Restore failed</h2>
      <p className="text-sm">{errorCopy}</p>
      <WizardActions>
        <button
          type="button"
          onClick={onClose}
          className="px-3 py-1.5 rounded-md border border-[var(--color-border)]"
        >
          Close
        </button>
        {errorDeepLink !== null && (
          <button
            type="button"
            onClick={() => {
              onClose();
              // `void`: `navigate` rejects only for an external target (this deep link is an
              // internal route); route errors go to the router's error boundary instead.
              void navigate(errorDeepLink);
            }}
            className="px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]"
          >
            Go to Updates
          </button>
        )}
      </WizardActions>
    </>
  );
}
