import type { ReactNode } from "react";

/** The buttons of the backup, restore and delete dialogs. */
export const WIZARD_BUTTON = {
  primary: "px-3 py-1.5 rounded-md bg-[var(--color-accent)] text-[var(--color-accent-fg)]",
  danger: "px-3 py-1.5 rounded-md bg-[var(--color-danger-fill)] text-white",
  outline: "px-3 py-1.5 rounded-md border border-[var(--color-border)]",
} as const;

export function WizardDialog({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <dialog
      open
      aria-modal="true"
      data-testid={testId}
      className="fixed inset-0 bg-black/50 flex items-center justify-center p-4 border-0 max-w-none w-full h-full m-0"
    >
      <div className="bg-[var(--color-bg)] rounded-lg max-w-lg w-full p-6 space-y-4 border border-[var(--color-border)]">
        {children}
      </div>
    </dialog>
  );
}

/** The right-aligned buttons at the foot of a step. */
export function WizardActions({ children }: { readonly children: ReactNode }) {
  return <div className="flex gap-2 justify-end">{children}</div>;
}

/** How far a long operation is: a bar when the total is known, a pulsing one until then. */
export function WizardProgress({
  testIdPrefix,
  done,
  total,
  stage,
}: {
  readonly testIdPrefix: "export" | "import";
  readonly done: number | undefined;
  readonly total: number | undefined;
  readonly stage: string | undefined;
}) {
  const pct =
    total !== undefined && total > 0 && done !== undefined
      ? Math.min(100, Math.round((done / total) * 100))
      : null;
  return (
    <>
      {pct === null ? (
        <progress
          data-testid={`${testIdPrefix}-progress-indeterminate`}
          aria-valuetext="indeterminate"
          className="w-full h-2 bg-[var(--color-bg-subtle)] rounded overflow-hidden animate-pulse"
        />
      ) : (
        <progress
          data-testid={`${testIdPrefix}-progress-bar`}
          value={pct}
          max={100}
          aria-valuenow={pct}
          className="w-full h-2 bg-[var(--color-bg-subtle)] rounded overflow-hidden"
        />
      )}
      <p className="text-xs text-[var(--color-text-muted)]">Stage: {stage ?? "starting"}</p>
    </>
  );
}
