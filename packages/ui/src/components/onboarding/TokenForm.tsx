import type React from "react";
import { type ReactNode, useState } from "react";
import { createIpcClient } from "../../ipc/client";
import { buttonStyle, plainError } from "../../pages/onboarding/onboarding-ui";

const INPUT: React.CSSProperties = {
  width: "100%",
  padding: "6px 8px",
  borderRadius: "var(--radius-md)",
  border: "1px solid var(--color-border)",
  background: "var(--color-surface)",
  color: "var(--color-fg)",
  fontSize: 12,
  marginTop: 4,
};

/**
 * Sign-in with one personal API token (monday.com), sent ONCE to `connector.auth` and cleared from
 * state whatever the answer. The token never leaves this component except in that one call.
 */
export function TokenForm({
  serviceId,
  displayName,
  onConnected,
}: {
  readonly serviceId: string;
  readonly displayName: string;
  readonly onConnected: () => void;
}): ReactNode {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = token.trim() !== "" && !busy;

  const submit = async (): Promise<void> => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    let ok = false;
    try {
      await createIpcClient().call("connector.auth", {
        service: serviceId,
        personalAccessToken: token.trim(),
      });
      ok = true;
    } catch (e) {
      setError(plainError(e));
    } finally {
      setToken("");
      setBusy(false);
    }
    // After the token is cleared: a connected tile replaces this form.
    if (ok) onConnected();
  };

  return (
    <div style={{ marginTop: 8, fontSize: 12 }}>
      <label style={{ display: "block" }}>
        <span>Personal API token</span>
        <input
          aria-label={`${displayName} API token`}
          type="password"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          style={INPUT}
        />
      </label>
      <div style={{ fontSize: 11, marginTop: 4, color: "var(--color-fg-muted)" }}>
        A personal token can do everything its user can. Nimbus writes only what you approve.
      </div>
      {error !== null && (
        <div role="alert" style={{ color: "var(--color-error)", marginTop: 6 }}>
          {error}
        </div>
      )}
      <button
        type="button"
        disabled={!ready}
        onClick={() => void submit()}
        style={{ ...buttonStyle("primary", !ready), marginTop: 8, padding: "4px 12px" }}
      >
        {busy ? "Connecting…" : `Connect ${displayName}`}
      </button>
    </div>
  );
}
