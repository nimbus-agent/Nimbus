import type { ReactNode, SyntheticEvent } from "react";
import { useModal } from "../../hooks/useModal";

interface FormDialogProps {
  readonly label: string;
  readonly title: string;
  /** Tailwind max width of the form card. */
  readonly widthClass: string;
  readonly error: string | null;
  readonly submitDisabled: boolean;
  readonly submitText: string;
  readonly onSubmit: (e: SyntheticEvent) => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** A modal form: title, fields, the failure of the last submit, Cancel and the submit button. */
export function FormDialog(props: FormDialogProps) {
  const dialogRef = useModal(props.onClose);
  return (
    <dialog
      ref={dialogRef}
      open
      aria-modal="true"
      aria-label={props.label}
      className="fixed inset-0 z-50 m-0 max-w-none max-h-none w-full h-full p-0 border-0 flex items-center justify-center bg-black/50"
    >
      <form
        onSubmit={props.onSubmit}
        className={`bg-[var(--color-surface)] rounded-lg shadow-xl p-6 w-full ${props.widthClass} flex flex-col gap-4 max-h-[90vh] overflow-y-auto`}
      >
        <h2 className="text-lg font-semibold">{props.title}</h2>

        {props.children}

        {props.error && <p className="text-[var(--color-danger-text)] text-sm">{props.error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={props.onClose} className="px-3 py-1 rounded border">
            Cancel
          </button>
          <button
            type="submit"
            disabled={props.submitDisabled}
            className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
          >
            {props.submitText}
          </button>
        </div>
      </form>
    </dialog>
  );
}
