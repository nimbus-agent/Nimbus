import { type PropsWithChildren, useEffect, useRef } from "react";
import { type NavigateFunction, useNavigate } from "react-router";
import { createIpcClient } from "../ipc/client";
import { diagConnectorCount, diagItemCount, getMeta } from "../ipc/gateway-replies";
import type { ConnectionState, DiagSnapshot } from "../ipc/types";
import { useNimbusStore } from "../store";

const FIRST_CONNECT_ATTEMPTS = 5;
const FIRST_CONNECT_BACKOFF_MS = [200, 500, 1000, 2000, 4000];

interface RunFirstConnectArgs {
  client: ReturnType<typeof createIpcClient>;
  navigate: NavigateFunction;
  firstConnectHandled: { current: boolean };
  isCancelled: () => boolean;
}

function isFreshInstall(snap: DiagSnapshot, meta: string | null): boolean {
  if (meta != null) {
    return false;
  }
  if (diagConnectorCount(snap) !== 0) {
    return false;
  }
  return diagItemCount(snap) === 0;
}

async function tryFirstConnectOnce(
  args: RunFirstConnectArgs,
): Promise<"done" | "cancelled" | "failed"> {
  if (args.isCancelled()) {
    return "cancelled";
  }
  try {
    const snap = await args.client.call<DiagSnapshot>("diag.snapshot");
    if (args.isCancelled()) {
      return "cancelled";
    }
    const meta = await getMeta(args.client, "onboarding_completed");
    if (args.isCancelled()) {
      return "cancelled";
    }
    // `void`, not `await`: `navigate` rejects only for an external target (both routes here are
    // internal), and awaiting it would let a navigation failure masquerade as a failed IPC attempt
    // and re-run `diag.snapshot`/`db.getMeta` through the retry loop.
    void args.navigate(isFreshInstall(snap, meta) ? "/onboarding/welcome" : "/", {
      replace: true,
    });
    return "done";
  } catch {
    return "failed";
  }
}

async function runFirstConnect(args: RunFirstConnectArgs): Promise<void> {
  if (args.firstConnectHandled.current) {
    return;
  }
  args.firstConnectHandled.current = true;
  for (let attempt = 0; attempt < FIRST_CONNECT_ATTEMPTS; attempt++) {
    const result = await tryFirstConnectOnce(args);
    if (result !== "failed") {
      return;
    }
    if (attempt === FIRST_CONNECT_ATTEMPTS - 1) {
      args.firstConnectHandled.current = false;
      return;
    }
    await new Promise((r) => setTimeout(r, FIRST_CONNECT_BACKOFF_MS[attempt])); // NOSONAR S9382: retry loop - the backoff must elapse before the next first-connect attempt
  }
}

interface GatewayConnectionProviderProps extends PropsWithChildren {
  /**
   * Whether the first `connected` event routes this window (`/` for a returning user,
   * `/onboarding/welcome` for a fresh install). Only the main window does; the Quick Query and
   * HITL popups pass `false`: the 2026-12-12 Windows smoke pass found the routing replacing their
   * `/quick` and `/hitl-popup` with `/`, so both popups showed the whole app.
   */
  readonly routeOnFirstConnect?: boolean;
}

export function GatewayConnectionProvider({
  children,
  routeOnFirstConnect = true,
}: Readonly<GatewayConnectionProviderProps>) {
  const navigate = useNavigate();
  const setConnectionState = useNimbusStore((s) => s.setConnectionState);
  const firstConnectHandled = useRef(false);

  useEffect(() => {
    const client = createIpcClient();
    let stopState: (() => void) | null = null;
    let stopNotif: (() => void) | null = null;
    let cancelled = false;
    const isCancelled = () => cancelled;

    const init = async () => {
      stopState = await client.onConnectionState((state: ConnectionState) => {
        if (cancelled) return;
        setConnectionState(state);
        if (state === "connected" && routeOnFirstConnect) {
          void runFirstConnect({ client, navigate, firstConnectHandled, isCancelled });
        }
      });
      if (cancelled) {
        stopState?.();
        return;
      }
      stopNotif = await client.subscribe(() => {
        // Sub-projects B/C/D consume notifications
      });
      if (cancelled) stopNotif?.();
    };

    void init();
    return () => {
      cancelled = true;
      stopState?.();
      stopNotif?.();
    };
  }, [navigate, setConnectionState, routeOnFirstConnect]);

  return <>{children}</>;
}
