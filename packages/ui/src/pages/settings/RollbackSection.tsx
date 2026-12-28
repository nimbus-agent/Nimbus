import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";

/**
 * Phase 9 slice 4c-2b: rolling the app back to the version the last update left. Two steps:
 * `desktop_rollback_prepare` downloads and verifies that release (nothing changes yet), then
 * `desktop_rollback_confirm` stops the gateway, puts back the index that version can open, and
 * installs it. The shell decides what is offered (`RollbackView`); this only shows it. Slice 4c-3:
 * when the update's gateway failed to start twice, the shell opens this panel itself and the
 * view says why (`suggested`).
 */
export type IndexPlan =
  | { readonly kind: "keep" }
  | { readonly kind: "restore"; readonly backup: string; readonly recordedAt: string }
  | { readonly kind: "fresh"; readonly recordedAt: string };

export interface RollbackView {
  readonly offer: { readonly previousVersion: string; readonly index: IndexPlan } | null;
  /** Why there is an update to roll back but no rollback is offered. */
  readonly refused: string | null;
  /** The version downloaded and verified, waiting for the owner to confirm. */
  readonly ready: string | null;
  /** The download is running (this panel may have been opened after it started). */
  readonly preparing: boolean;
  /** Confirm has stopped the gateway; Nimbus restarts next. */
  readonly rollingBack: boolean;
  /** Offered because this update's gateway failed to start twice (slice 4c-3). */
  readonly suggested: boolean;
  readonly rolledBack: {
    readonly from: string;
    readonly to: string;
    readonly at: number;
    readonly aside: string | null;
  } | null;
}

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** What happens to the index, said before the owner confirms. */
export function lossLine(index: IndexPlan, current: string): string {
  switch (index.kind) {
    case "keep":
      return "Your index stays as it is: this update did not change it.";
    case "restore":
      return `Your index goes back to the copy saved before this update changed it (${when(index.recordedAt)}). Anything Nimbus indexed, and any change you made in it, since then is not in that copy. The ${current} index is kept in a rollback folder in the Nimbus data folder.`;
    case "fresh":
      return `Nimbus ${current} built a new index (${when(index.recordedAt)}); the earlier version starts with an empty one and indexes again. The ${current} index is kept in a rollback folder in the Nimbus data folder.`;
  }
}

type Step = "idle" | "downloading" | "cancelling" | "rolling-back";

interface Props {
  readonly view: RollbackView;
  readonly currentVersion: string;
  /** An update check or install is running: rolling back waits. */
  readonly disabled: boolean;
  readonly onError: (message: string) => void;
  /** Re-reads the panel's status. */
  readonly onChanged: () => void;
}

export function RollbackSection({ view, currentVersion, disabled, onError, onChanged }: Props) {
  const [step, setStep] = useState<Step>("idle");

  const run = async (command: string, during: Exclude<Step, "idle">) => {
    setStep(during);
    try {
      // Confirm resolves only if the app is about to restart; on Windows the installer takes
      // over first.
      await invoke(command);
      if (during !== "rolling-back") setStep("idle");
    } catch (e) {
      onError(String(e));
      setStep("idle");
    } finally {
      onChanged();
    }
  };

  const busy = disabled || view.preparing || view.rollingBack || step !== "idle";
  const done = view.rolledBack;

  return (
    <div className="space-y-2 text-sm" data-testid="rollback-section">
      {done !== null && (
        <p>
          Rolled back from {done.from} to {done.to}.
          {done.aside !== null &&
            ` The ${done.from} index is in the ${done.aside} folder of the Nimbus data folder; delete it when you no longer need it.`}
        </p>
      )}
      {view.rollingBack && step === "idle" && (
        <output className="block">Rolling back; Nimbus will restart…</output>
      )}
      {view.suggested && view.offer !== null && (
        <p data-testid="rollback-suggested">
          Nimbus {currentVersion}'s gateway failed to start twice since the update. Rolling back
          returns to Nimbus {view.offer.previousVersion}.
        </p>
      )}
      {view.refused !== null && (
        <p className="text-[var(--color-text-muted)]">
          Rolling back is not possible: {view.refused}.
        </p>
      )}
      {view.offer !== null && view.ready !== view.offer.previousVersion && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              run("desktop_rollback_prepare", "downloading").catch(() => undefined);
            }}
            disabled={busy}
            className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
          >
            {step === "downloading" || view.preparing
              ? `Downloading Nimbus ${view.offer.previousVersion}…`
              : `Roll back to ${view.offer.previousVersion}…`}
          </button>
        </div>
      )}
      {view.offer !== null && view.ready === view.offer.previousVersion && (
        <div className="rounded border border-[var(--color-border)] p-3 space-y-2">
          <div className="font-medium">
            Nimbus {view.offer.previousVersion} is downloaded and verified
          </div>
          <p>{lossLine(view.offer.index, currentVersion)}</p>
          <p>The gateway stops, the earlier version installs, and Nimbus restarts.</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                run("desktop_rollback_confirm", "rolling-back").catch(() => undefined);
              }}
              disabled={busy}
              className="px-3 py-1.5 text-sm rounded bg-[var(--color-danger-fill)] text-white disabled:opacity-50"
            >
              {step === "rolling-back"
                ? "Rolling back; Nimbus will restart…"
                : `Roll back to ${view.offer.previousVersion} and restart`}
            </button>
            <button
              type="button"
              onClick={() => {
                run("desktop_rollback_cancel", "cancelling").catch(() => undefined);
              }}
              disabled={busy}
              className="px-3 py-1.5 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
