import type { RunningSync } from "../../ipc/sync-progress";
import { byDisplayName } from "../../lib/catalog-names";

interface Props {
  readonly syncs: readonly RunningSync[];
  /** `service id → display name`. */
  readonly names: ReadonlyMap<string, string>;
}

/** How far each running sync is, so a slow one can be told from a stuck one. Nothing when none runs. */
export function SyncingNow({ syncs, names }: Props) {
  if (syncs.length === 0) return null;
  return (
    <section
      aria-label="Syncing now"
      className="px-4 py-3 text-sm border border-[var(--color-border)] rounded-md"
    >
      <h3 className="font-medium text-[var(--color-fg)] mb-1">Syncing now</h3>
      <ul>
        {byDisplayName(syncs, (s) => s.service, names).map(({ row, name }) => (
          <li key={row.service} className="flex gap-4 py-0.5">
            <span className="w-44 text-[var(--color-fg)]">{name}</span>
            <span
              className={row.quiet ? "text-[var(--color-amber)]" : "text-[var(--color-fg-muted)]"}
            >
              {row.text}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
