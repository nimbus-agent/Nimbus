import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useIpcSubscription } from "../hooks/useIpcSubscription";

/** The desktop supervisor's state (`supervisor.rs` `StateSnapshot`). */
type SupervisorPhase =
  | "starting"
  | "checking"
  | "running"
  | "failed"
  | "newer-gateway"
  | "stopping";

interface SupervisorState {
  phase: SupervisorPhase;
  logPath: string | null;
  gatewayVersion: string | null;
  appVersion: string;
  detail: string | null;
}

const PHASES: ReadonlySet<string> = new Set([
  "starting",
  "checking",
  "running",
  "failed",
  "newer-gateway",
  "stopping",
]);

function optionalString(v: unknown): boolean {
  return v === null || v === undefined || typeof v === "string";
}

function isSupervisorState(v: unknown): v is SupervisorState {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.phase === "string" &&
    PHASES.has(o.phase) &&
    typeof o.appVersion === "string" &&
    optionalString(o.logPath) &&
    optionalString(o.gatewayVersion) &&
    optionalString(o.detail)
  );
}

const bannerStyle = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  gap: 12,
  padding: "10px 16px",
  background: "rgba(212, 166, 87, 0.15)",
  borderBottom: "1px solid var(--color-amber)",
  color: "var(--color-fg)",
} as const;

const buttonStyle = {
  padding: "6px 14px",
  borderRadius: "var(--radius-md)",
  border: "1px solid var(--color-amber)",
  background: "transparent",
  color: "var(--color-amber)",
  cursor: "pointer",
  flexShrink: 0,
} as const;

function useSupervisorState(): SupervisorState | null {
  const [state, setState] = useState<SupervisorState | null>(null);
  // An event that arrives before the initial read is newer than it: keep the event's state.
  const heardEvent = useRef(false);

  const onState = useCallback((payload: unknown) => {
    if (!isSupervisorState(payload)) return;
    heardEvent.current = true;
    setState(payload);
  }, []);
  useIpcSubscription<unknown>("supervisor://state", onState);

  useEffect(() => {
    let cancelled = false;
    invoke("supervisor_state")
      .then((s) => {
        if (!cancelled && !heardEvent.current && isSupervisorState(s)) setState(s);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/**
 * The gateway's state as the desktop supervisor sees it. Renders for every phase but `running`;
 * a `running` gateway the bridge has not reached yet (`offline`) still offers Start Gateway.
 */
export function GatewayStatusBanner({ offline }: Readonly<{ offline: boolean }>) {
  const state = useSupervisorState();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onStart = async () => {
    setPending(true);
    setError(null);
    try {
      await invoke("supervisor_start");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const startButton = (disabled: boolean, label = "Start Gateway") => (
    <button
      type="button"
      onClick={onStart}
      disabled={disabled || pending}
      style={{ ...buttonStyle, cursor: disabled || pending ? "default" : "pointer" }}
    >
      {label}
    </button>
  );

  // Before the first snapshot the app is still launching: never flash "not running" with an
  // enabled Start Gateway.
  const phase = state?.phase ?? "starting";
  if (phase === "running" && !offline) return null;

  let message: ReactNode;
  let button: ReactNode = null;
  switch (phase) {
    case "starting":
    case "checking":
      message = "Starting Nimbus…";
      button = startButton(true);
      break;
    case "failed":
      message = (
        <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span>Nimbus could not start its gateway.</span>
          {state?.logPath ? <span>{`Log: ${state.logPath}`}</span> : null}
          {state?.detail ? <span>{state.detail}</span> : null}
        </span>
      );
      button = startButton(false);
      break;
    case "newer-gateway":
      message = `A newer Nimbus gateway (v${state?.gatewayVersion ?? "?"}) is running than this app (v${state?.appVersion ?? "?"}). Update the app, or quit the other Nimbus.`;
      break;
    case "stopping":
      message = "Stopping Nimbus…";
      break;
    case "running":
      message = "Gateway is not running.";
      button = startButton(false);
      break;
  }

  return (
    <div role="alert" style={bannerStyle}>
      <span>
        {message}
        {error ? ` (${error})` : ""}
      </span>
      {button}
    </div>
  );
}
