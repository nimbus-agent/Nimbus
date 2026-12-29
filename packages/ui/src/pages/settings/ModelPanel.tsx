import { useState } from "react";
import { PullDialog } from "../../components/settings/model/PullDialog";
import { RouterStatus } from "../../components/settings/model/RouterStatus";
import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { StaleChip } from "../../components/settings/StaleChip";
import { pullPercent } from "../../lib/pull-percent";
import { ModelRow } from "./ModelPanel/ModelRow";
import { loadedKeyFor } from "./ModelPanel/model-key";
import { useModels } from "./ModelPanel/useModels";

export function ModelPanel() {
  const {
    models,
    routerStatus,
    loadedKeys,
    activeRow,
    offline,
    fetchError,
    memoryError,
    busyKeys,
    refresh,
    onSetLoaded,
    onSetDefault,
  } = useModels();
  const [pullOpen, setPullOpen] = useState(false);
  const writeDisabled = offline;

  return (
    <section className="p-6 space-y-6">
      <PanelHeader
        title="Model"
        description="Installed local models, task-type defaults, and router decisions."
        livePill={offline ? <StaleChip /> : undefined}
      />
      {fetchError !== null && (
        <PanelError message={`Failed to load model status: ${fetchError}`} onRetry={refresh} />
      )}
      {memoryError !== null && <PanelError message={memoryError} />}

      {routerStatus !== null && <RouterStatus status={routerStatus} />}

      {activeRow !== undefined && (
        <div
          data-testid="active-pull-banner"
          className="rounded-md border border-[var(--color-border)] p-3 text-sm"
        >
          Pulling <span className="font-medium">{activeRow.modelName}</span> via{" "}
          {activeRow.provider} — {pullPercent(activeRow)}%
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setPullOpen(true)}
          disabled={writeDisabled}
          className="px-3 py-1 rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Pull new model…
        </button>
      </div>

      <ul className="divide-y divide-[var(--color-border)] border border-[var(--color-border)] rounded-md">
        {models.map((m) => {
          const key = loadedKeyFor(m);
          return (
            <ModelRow
              key={key}
              model={m}
              loaded={loadedKeys[key] === true}
              busy={busyKeys.has(key)}
              writeDisabled={writeDisabled}
              onSetLoaded={onSetLoaded}
              onSetDefault={onSetDefault}
            />
          );
        })}
      </ul>

      <PullDialog open={pullOpen} onClose={() => setPullOpen(false)} />
    </section>
  );
}
