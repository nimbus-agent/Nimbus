import { type ReactNode, useEffect } from "react";
import { PageHeader } from "../components/chrome/PageHeader";
import { AuditFeed } from "../components/dashboard/AuditFeed";
import { ConnectorGrid } from "../components/dashboard/ConnectorGrid";
import { IndexMetricsStrip } from "../components/dashboard/IndexMetricsStrip";
import { PackSections } from "../components/home/PackSections";
import { TryRolePackCard } from "../components/home/TryRolePackCard";
import { StaleChip } from "../components/settings/StaleChip";
import { reportPaint } from "../lib/bench-paint";
import { useNimbusStore } from "../store";

export function Dashboard(): ReactNode {
  // Perf surface S3: inert unless the app runs under NIMBUS_BENCH=1.
  useEffect(() => reportPaint("dashboard"), []);
  // The panels below keep their last-known values while the gateway is down; say so.
  const offline = useNimbusStore((s) => s.connectionState === "disconnected");
  return (
    <>
      <PageHeader title="Dashboard" />
      <div className="p-6 space-y-6">
        {offline ? <StaleChip /> : null}
        <TryRolePackCard />
        <PackSections />
        <IndexMetricsStrip />
        <ConnectorGrid />
        <AuditFeed />
      </div>
    </>
  );
}
