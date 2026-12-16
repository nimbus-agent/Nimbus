import type { ReactNode } from "react";
import { useNimbusStore } from "../../store";
import { ProfileHealthPill } from "./ProfileHealthPill";

interface Props {
  readonly title: string;
  readonly profile?: string;
}

export function PageHeader({ title, profile }: Props): ReactNode {
  const aggregateHealth = useNimbusStore((s) => s.aggregateHealth);
  // The gateway's active profile (`profile.list`, kept current by the root layout); `null` is the
  // base `nimbus.toml`. Before the 2026-12-12 smoke pass no page passed `profile`, so the pill
  // said "default" whatever was active.
  const active = useNimbusStore((s) => s.active);
  const redConnectors = useNimbusStore((s) => s.redConnectors);
  const amberConnectors = useNimbusStore((s) => s.amberConnectors);
  const shown = profile ?? active ?? "default";
  return (
    <header className="flex items-center justify-between px-6 h-12 border-b border-[var(--color-border)]">
      <h1 className="text-base font-medium text-[var(--color-fg)]">{title}</h1>
      <ProfileHealthPill
        profile={shown}
        aggregateHealth={aggregateHealth}
        redConnectors={redConnectors}
        amberConnectors={amberConnectors}
      />
    </header>
  );
}
