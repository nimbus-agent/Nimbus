import { MigrationsSection, useMigrations } from "./PendingUpdates/migrations";
import { UpdatesSection, useExtensionUpdates } from "./PendingUpdates/updates";

export type {
  AvailableUpdateUi,
  MigrationRowUi,
  UpdateApplyResultUi,
} from "./PendingUpdates/types";

interface PendingUpdatesProps {
  readonly offline: boolean;
  readonly pollIntervalMs?: number;
}

const DEFAULT_POLL_MS = 5 * 60_000;

export function PendingUpdates({
  offline,
  pollIntervalMs = DEFAULT_POLL_MS,
}: Readonly<PendingUpdatesProps>) {
  const updates = useExtensionUpdates(offline, pollIntervalMs);
  const migrations = useMigrations(offline, pollIntervalMs);

  if (offline) return null;
  const showUpdates = updates.error === null && updates.list.length > 0;
  if (!showUpdates && migrations.migrations.length === 0) return null;

  const migrationsSection =
    migrations.migrations.length === 0 ? null : <MigrationsSection {...migrations} />;

  if (!showUpdates) return migrationsSection;

  return (
    <>
      {migrationsSection}
      <UpdatesSection {...updates} />
    </>
  );
}
