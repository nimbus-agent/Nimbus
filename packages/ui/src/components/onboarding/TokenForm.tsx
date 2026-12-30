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

/** What a service asks for beside the token, and what its owner should know about the token. */
type TokenKind = { readonly organization: boolean; readonly note: string };

const ANY_TOKEN: TokenKind = {
  organization: false,
  note: "A personal token can do everything its user can. Nimbus writes only what you approve.",
};
const KINDS: Readonly<Record<string, TokenKind>> = {
  azure_devops: {
    organization: true,
    note: "Make the token for this one organization, with the rights Work Items (Read) and Project and Team (Read), and also Code (Read) for pull requests and Build (Read) for builds. To let Nimbus change tickets, each time with your approval, choose Work Items (Read & write).",
  },
};

/**
 * Sign-in with one personal API token (monday.com; Azure DevOps with its organization), sent ONCE to
 * `connector.auth` and cleared from state whatever the answer. The token never leaves this component
 * except in that one call.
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
  const { organization, note } = KINDS[serviceId] ?? ANY_TOKEN;
  const [org, setOrg] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remark, setRemark] = useState<string | null>(null);
  const ready = token.trim() !== "" && (!organization || org.trim() !== "") && !busy;

  const submit = async (): Promise<void> => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    let ok = false;
    let said: string | undefined;
    try {
      const reply = await createIpcClient().call<{ note?: string } | null>("connector.auth", {
        service: serviceId,
        ...(organization ? { org: org.trim() } : {}),
        personalAccessToken: token.trim(),
      });
      said = reply?.note;
      ok = true;
    } catch (e) {
      setError(plainError(e));
    } finally {
      setOrg("");
      setToken("");
      setBusy(false);
    }
    // After the token is cleared: a connected tile replaces this form.
    if (!ok) return;
    if (said === undefined) onConnected();
    else setRemark(said);
  };

  if (remark !== null) {
    return (
      <div style={{ marginTop: 8, fontSize: 12 }}>
        <output style={{ display: "block" }}>{`${displayName} is connected. ${remark}`}</output>
        <button
          type="button"
          onClick={onConnected}
          style={{ ...buttonStyle("primary"), marginTop: 8, padding: "4px 12px" }}
        >
          OK
        </button>
      </div>
    );
  }

  return (
    <div style={{ marginTop: 8, fontSize: 12 }}>
      {organization && (
        <label style={{ display: "block", marginBottom: 6 }}>
          <span>Organization (name or address)</span>
          <input
            aria-label={`${displayName} organization`}
            type="text"
            autoComplete="off"
            value={org}
            onChange={(e) => setOrg(e.target.value)}
            style={INPUT}
          />
        </label>
      )}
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
      <div style={{ fontSize: 11, marginTop: 4, color: "var(--color-fg-muted)" }}>{note}</div>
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
