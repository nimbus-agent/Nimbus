import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import { Outlet, useNavigate } from "react-router";
import { Sidebar } from "../components/chrome/Sidebar";
import { GatewayStatusBanner } from "../components/GatewayOfflineBanner";
import { HotkeyFailedBanner } from "../components/HotkeyFailedBanner";
import { useIpcSubscription } from "../hooks/useIpcSubscription";
import type { HitlRequest } from "../ipc/types";
import { switchNoticeFrom } from "../lib/profile-switch";
import { BriefRunsProvider } from "../providers/BriefRunsProvider";
import { OncallBriefsProvider } from "../providers/OncallBriefsProvider";
import { RolePacksProvider } from "../providers/RolePacksProvider";
import { useNimbusStore } from "../store";

/** The routes the tray may open (`tray://navigate`): the settings pages, by an exact path. */
export function isTrayRoute(path: unknown): path is string {
  return typeof path === "string" && /^\/settings(\/[a-z-]+)?$/.test(path);
}

interface ConsentRequestPayload {
  request_id: string;
  prompt: string;
  details?: Record<string, unknown>;
  action_type?: string | null;
  confirm_text?: string | null;
  received_at_ms: number;
}

interface ConsentResolvedPayload {
  request_id: string;
  approved: boolean;
}

export function RootLayout() {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const aggregateHealth = useNimbusStore((s) => s.aggregateHealth);
  const redConnectors = useNimbusStore((s) => s.redConnectors);
  const amberConnectors = useNimbusStore((s) => s.amberConnectors);
  const pendingHitl = useNimbusStore((s) => s.pendingHitl);
  const setPendingHitl = useNimbusStore((s) => s.setPendingHitl);
  const pending = useNimbusStore((s) => s.pending);
  const enqueue = useNimbusStore((s) => s.enqueue);
  const resolveHitl = useNimbusStore((s) => s.resolve);
  const requestHighlight = useNimbusStore((s) => s.requestHighlight);
  const clearHighlight = useNimbusStore((s) => s.clearHighlight);
  const offline = connectionState === "disconnected";
  const navigate = useNavigate();

  useEffect(() => {
    emit("tray://state-changed", {
      icon: aggregateHealth,
      badge: pendingHitl,
      red: redConnectors,
      amber: amberConnectors,
    }).catch(() => undefined);
  }, [aggregateHealth, pendingHitl, redConnectors, amberConnectors]);

  useEffect(() => {
    setPendingHitl(pending.length);
  }, [pending.length, setPendingHitl]);

  const onTrayConnector = useCallback(
    (p: { readonly name: string }) => {
      // `void`: `navigate` rejects only for an external target, and "/" is internal; route errors
      // go to the router's error boundary instead.
      void navigate("/");
      requestHighlight(p.name);
      setTimeout(() => clearHighlight(), 1500);
    },
    [navigate, requestHighlight, clearHighlight],
  );
  useIpcSubscription<{ name: string }>("tray://open-connector", onTrayConnector);

  // The tray's Settings and "Update to Nimbus X…" items. Only the settings pages are honoured.
  const onTrayNavigate = useCallback(
    (path: string) => {
      if (isTrayRoute(path)) void navigate(path);
    },
    [navigate],
  );
  useIpcSubscription<string>("tray://navigate", onTrayNavigate);

  // Phase 9 slice 4c-3: the shell opens Settings → Updates when an update's gateway failed to
  // start twice, but that can happen before this page listens. Ask once on load as well.
  useEffect(() => {
    invoke<{ readonly rollback?: { readonly suggested?: unknown } } | null>("desktop_update_status")
      .then((v) => {
        if (v?.rollback?.suggested === true) void navigate("/settings/updates");
      })
      .catch(() => undefined);
  }, [navigate]);

  const onConsentRequest = useCallback(
    (p: ConsentRequestPayload) => {
      const request: HitlRequest = {
        requestId: p.request_id,
        prompt: p.prompt,
        receivedAtMs: p.received_at_ms,
      };
      if (p.details !== undefined) request.details = p.details;
      if (typeof p.action_type === "string") request.actionType = p.action_type;
      if (typeof p.confirm_text === "string" && p.confirm_text !== "")
        request.confirmText = p.confirm_text;
      enqueue(request);
    },
    [enqueue],
  );
  useIpcSubscription<ConsentRequestPayload>("consent://request", onConsentRequest);

  const onConsentResolved = useCallback(
    (p: ConsentResolvedPayload) => {
      resolveHitl(p.request_id, p.approved);
    },
    [resolveHitl],
  );
  useIpcSubscription<ConsentResolvedPayload>("consent://resolved", onConsentResolved);

  // Phase 9 slice 5b (B1 S4-F8): the shell applies a profile switch itself (restarting its own
  // gateway, never over a pending approval); every window only records what it was told.
  const setSwitchNotice = useNimbusStore((s) => s.setSwitchNotice);
  const switchNotice = useNimbusStore((s) => s.switchNotice);
  const onProfileSwitched = useCallback(
    (p: unknown) => {
      const notice = switchNoticeFrom(p);
      if (notice !== null) setSwitchNotice(notice);
    },
    [setSwitchNotice],
  );
  useIpcSubscription<unknown>("profile://switched", onProfileSwitched);
  // A `now` restart is done once the bridge has dropped and come back.
  const restartDropped = useRef(false);
  useEffect(() => {
    if (switchNotice?.restart !== "now") {
      restartDropped.current = false;
      return;
    }
    if (connectionState !== "connected") {
      restartDropped.current = true;
    } else if (restartDropped.current) {
      restartDropped.current = false;
      setSwitchNotice({ name: switchNotice.name, restart: "applied" });
    }
  }, [connectionState, switchNotice, setSwitchNotice]);

  useEffect(() => {
    invoke<ConsentRequestPayload[]>("get_pending_hitl")
      .then((list) => {
        for (const p of list ?? []) {
          const request: HitlRequest = {
            requestId: p.request_id,
            prompt: p.prompt,
            receivedAtMs: p.received_at_ms,
          };
          if (p.details !== undefined) request.details = p.details;
          if (typeof p.action_type === "string") request.actionType = p.action_type;
          if (typeof p.confirm_text === "string" && p.confirm_text !== "")
            request.confirmText = p.confirm_text;
          enqueue(request);
        }
      })
      .catch(() => undefined);
    // Run once on mount only; enqueue is stable from zustand.
  }, [enqueue]);

  return (
    <div className="h-screen flex flex-col">
      <GatewayStatusBanner offline={offline} />
      <HotkeyFailedBanner />
      <div className="flex flex-1 min-h-0">
        <OncallBriefsProvider>
          <BriefRunsProvider>
            <RolePacksProvider>
              <Sidebar />
              <main className="flex-1 overflow-auto">
                <Outlet />
              </main>
            </RolePacksProvider>
          </BriefRunsProvider>
        </OncallBriefsProvider>
      </div>
    </div>
  );
}
