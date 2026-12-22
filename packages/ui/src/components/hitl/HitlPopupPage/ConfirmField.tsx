import type { RefObject } from "react";

interface ConfirmFieldProps {
  readonly confirmText: string;
  readonly typed: string;
  readonly disabled: boolean;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onTyped: (value: string) => void;
}

/** The text a Wave 4 write asks the owner to type, and the field to type it in. */
export function ConfirmField({
  confirmText,
  typed,
  disabled,
  inputRef,
  onTyped,
}: ConfirmFieldProps) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-[var(--color-fg-muted)]">
        To approve, type exactly (case matters, no extra spaces):
      </p>
      <code
        data-testid="confirm-text"
        className="block font-mono text-xs border border-[var(--color-border)] rounded p-2 break-all"
      >
        {confirmText}
      </code>
      <label className="block text-xs text-[var(--color-fg)]" htmlFor="confirm-text-input">
        Type the text above to enable Approve
      </label>
      <input
        id="confirm-text-input"
        ref={inputRef}
        type="text"
        value={typed}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        onChange={(e) => onTyped(e.target.value)}
        onKeyDown={(e) => {
          // Enter never approves a confirm prompt.
          if (e.key === "Enter") e.preventDefault();
        }}
        className="w-full font-mono text-xs border border-[var(--color-border)] rounded p-2 bg-transparent"
      />
    </div>
  );
}
