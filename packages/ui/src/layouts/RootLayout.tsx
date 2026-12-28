import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import { Outlet, useNavigate } from "react-router";
import { Sidebar } from "../components/chrome/Sidebar";
import { GatewayStatusBanner } from "../components/GatewayOfflineBanner";
import { HotkeyFailedBanner } from "../components/HotkeyFailedBanner";
import { useActiveProfileSync } from "../hooks/useActiveProfileSync";
import { useHitlFeed } from "../hooks/useHitlFeed";
import { useIpcSubscription } from "../hooks/useIpcSubscription";
import { switchNoticeFrom } from "../lib/profile-switch";
import { ApprovalsProvider } from "../providers/ApprovalsProvider";
import { BriefRunsProvider } from "../providers/BriefRunsProvider";
import { OncallBriefsProvider } from "../providers/OncallBriefsProvider";
import { RolePacksProvider } from "../providers/RolePacksProvider";
import { useNimbusStore } from "../store";

/** The routes the tray may open (`tray://navigate`): Approvals and the settings pages, by an exact path. */
export function isTrayRoute(path: unknown): path is string {
  return typeof path === "string" && /^\/(?:approvals|settings(?:\/[a-z-]+)?)$/.test(path);
}

export function RootLayout() {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const aggregateHealth = useNimbusStore((s) => s.aggregateHealth);
  const redConnectors = useNimbusStore((s) => s.redConnectors);
  const amberConnectors = useNimbusStore((s) => s.amberConnectors);
  const pendingHitl = useNimbusStore((s) => s.pendingHitl);
  const setPendingHitl = useNimbusStore((s) => s.setPendingHitl);
  const pending = useNimbusStore((s) => s.pending);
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

  // The tray's Approvals, Settings and "Update to Nimbus X…" items. No other page is honoured.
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

  useHitlFeed();
  useActiveProfileSync();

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

  return (
    <div className="h-screen flex flex-col">
      <GatewayStatusBanner offline={offline} />
      <HotkeyFailedBanner />
      <div className="flex flex-1 min-h-0">
        <OncallBriefsProvider>
          <BriefRunsProvider>
            <RolePacksProvider>
              <ApprovalsProvider>
                <Sidebar />
                <main className="flex-1 overflow-auto">
                  <Outlet />
                </main>
              </ApprovalsProvider>
            </RolePacksProvider>
          </BriefRunsProvider>
        </OncallBriefsProvider>
      </div>
    </div>
  );
}
