import { useState } from "react";
import { useShellValue } from "../hooks/useShellValue";

interface HotkeyFailure {
  /** As a person on this system reads it: `Cmd+Shift+N` on macOS. */
  readonly hotkey: string;
  readonly error: string;
}

export function HotkeyFailedBanner() {
  // Asked for, not listened to: the shell registers the hotkey before any page has loaded.
  const { value: failure } = useShellValue<HotkeyFailure | null>("hotkey_failure");
  const [dismissed, setDismissed] = useState(false);

  if (!failure?.error || dismissed) return null;
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        padding: "8px 16px",
        background: "rgba(212, 166, 87, 0.12)",
        borderBottom: "1px solid var(--color-amber)",
        color: "var(--color-fg)",
        fontSize: 12,
      }}
    >
      <span>
        Quick-query hotkey (<strong>{failure.hotkey}</strong>) could not be registered — it may be
        bound by another app. Details: {failure.error}
      </span>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        style={{
          padding: "4px 10px",
          borderRadius: "var(--radius-md)",
          border: "1px solid var(--color-border)",
          background: "transparent",
          color: "var(--color-fg-muted)",
          cursor: "pointer",
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
