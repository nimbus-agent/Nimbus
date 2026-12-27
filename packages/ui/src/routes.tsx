import type { ReactNode } from "react";
import { createRoutesFromElements, Navigate, Route } from "react-router";
import { PopupLayout } from "./layouts/PopupLayout";
import { RootLayout } from "./layouts/RootLayout";
import { Approvals } from "./pages/Approvals";
import { BriefRun } from "./pages/BriefRun";
import { Briefs } from "./pages/Briefs";
import { Captures } from "./pages/Captures";
import { Dashboard } from "./pages/Dashboard";
import { HitlPopup } from "./pages/HitlPopup";
import { Incidents } from "./pages/Incidents";
import { Infrastructure } from "./pages/Infrastructure";
import { Marketplace } from "./pages/Marketplace";
import { Onboarding } from "./pages/Onboarding";
import { Oncall } from "./pages/Oncall";
import { Connect } from "./pages/onboarding/Connect";
import { Decisions } from "./pages/onboarding/Decisions";
import { Pack } from "./pages/onboarding/Pack";
import { Role } from "./pages/onboarding/Role";
import { Syncing } from "./pages/onboarding/Syncing";
import { Welcome } from "./pages/onboarding/Welcome";
import { QuickQuery } from "./pages/QuickQuery";
import { Settings } from "./pages/Settings";
import { StoredBrief } from "./pages/StoredBrief";
import { AuditPanel } from "./pages/settings/AuditPanel";
import { ConnectorsPanel } from "./pages/settings/ConnectorsPanel";
import { DataPanel } from "./pages/settings/DataPanel";
import { ModelPanel } from "./pages/settings/ModelPanel";
import { ProfilesPanel } from "./pages/settings/ProfilesPanel";
import { StartupPanel } from "./pages/settings/StartupPanel";
import { TelemetryPanel } from "./pages/settings/TelemetryPanel";
import { UpdatesPanel } from "./pages/settings/UpdatesPanel";
import { HitlStub } from "./pages/stubs/HitlStub";
import { Watchers } from "./pages/Watchers";
import { Workflows } from "./pages/Workflows";
import { GatewayConnectionProvider } from "./providers/GatewayConnectionProvider";

function Wrapper({ children }: { readonly children: ReactNode }) {
  return <GatewayConnectionProvider>{children}</GatewayConnectionProvider>;
}

/**
 * The app's route tree, shared by the browser router in `App.tsx` and the route tests. The shell's
 * popups (`quick`, `hitl-popup`) have their own layout and no first-connect routing; every other
 * page sits in the main window's `RootLayout`.
 */
export const appRoutes = createRoutesFromElements(
  <>
    {/* The shell's popups: their own layout, and no first-connect routing (it sent both to `/`). */}
    <Route
      element={
        <GatewayConnectionProvider routeOnFirstConnect={false}>
          <PopupLayout />
        </GatewayConnectionProvider>
      }
    >
      <Route path="quick" element={<QuickQuery />} />
      <Route path="hitl-popup" element={<HitlPopup />} />
    </Route>
    <Route
      element={
        <Wrapper>
          <RootLayout />
        </Wrapper>
      }
    >
      <Route index element={<Dashboard />} />
      <Route path="oncall" element={<Oncall />} />
      <Route path="incidents" element={<Incidents />} />
      <Route path="infrastructure" element={<Infrastructure />} />
      <Route path="approvals" element={<Approvals />} />
      <Route path="captures" element={<Captures />} />
      <Route path="briefs" element={<Briefs />} />
      <Route path="briefs/stored/:id" element={<StoredBrief />} />
      <Route path="briefs/:agent" element={<BriefRun />} />
      <Route path="onboarding" element={<Onboarding />}>
        <Route index element={<Navigate to="welcome" replace />} />
        <Route path="welcome" element={<Welcome />} />
        <Route path="role" element={<Role />} />
        <Route path="pack" element={<Pack />} />
        <Route path="connect" element={<Connect />} />
        <Route path="decisions" element={<Decisions />} />
        <Route path="syncing" element={<Syncing />} />
      </Route>
      <Route path="hitl" element={<HitlStub />} />
      <Route path="settings" element={<Settings />}>
        <Route index element={<Navigate to="model" replace />} />
        <Route path="model" element={<ModelPanel />} />
        <Route path="connectors" element={<ConnectorsPanel />} />
        <Route path="profiles" element={<ProfilesPanel />} />
        <Route path="audit" element={<AuditPanel />} />
        <Route path="data" element={<DataPanel />} />
        <Route path="telemetry" element={<TelemetryPanel />} />
        <Route path="updates" element={<UpdatesPanel />} />
        <Route path="startup" element={<StartupPanel />} />
      </Route>
      <Route path="marketplace" element={<Marketplace />} />
      <Route path="watchers" element={<Watchers />} />
      <Route path="workflows" element={<Workflows />} />
    </Route>
  </>,
);
