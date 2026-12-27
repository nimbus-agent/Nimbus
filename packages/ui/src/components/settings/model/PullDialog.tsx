import { useModal } from "../../../hooks/useModal";
import { ProviderChoice } from "./PullDialog/ProviderChoice";
import { PullProgressBar } from "./PullDialog/PullProgressBar";
import { usePull } from "./PullDialog/usePull";

interface Props {
  readonly open: boolean;
  readonly onClose: () => void;
}

export function PullDialog({ open, onClose }: Props) {
  const dialogRef = useModal(onClose, open);
  const {
    activePullId,
    pullProgress,
    pullStalled,
    provider,
    setProvider,
    modelName,
    setModelName,
    available,
    noRuntime,
    submitting,
    error,
    onSubmit,
    onCancel,
  } = usePull(open);

  if (!open) return null;

  const activeRow = activePullId === null ? undefined : pullProgress[activePullId];

  return (
    <dialog
      ref={dialogRef}
      open
      aria-modal="true"
      aria-label="Pull model"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 border-0 max-w-none max-h-none w-full h-full m-0"
    >
      <div className="bg-[var(--color-bg)] rounded-md p-6 w-[480px] border border-[var(--color-border)]">
        <h3 className="text-lg font-semibold mb-4">Pull a model</h3>

        <ProviderChoice
          available={available}
          provider={provider}
          noRuntime={noRuntime}
          onProvider={setProvider}
        />

        <label className="block mb-4 text-sm">
          <span className="block mb-1">Model name</span>
          <input
            type="text"
            value={modelName}
            onChange={(e) => setModelName(e.target.value)}
            placeholder="gemma:2b"
            aria-label="Model name"
            className="w-full px-3 py-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)]"
          />
        </label>

        {(activeRow !== undefined || activePullId !== null) && (
          <PullProgressBar stalled={pullStalled} row={activeRow} />
        )}

        {error !== null && <p className="text-sm text-[var(--color-danger-text)] mb-3">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1 rounded border border-[var(--color-border)]"
          >
            Close
          </button>
          {activePullId === null ? (
            <button
              type="button"
              onClick={onSubmit}
              disabled={submitting || noRuntime || modelName.trim() === ""}
              aria-label="Pull"
              className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
            >
              Pull
            </button>
          ) : (
            <button
              type="button"
              onClick={onCancel}
              aria-label="Cancel pull"
              className="px-3 py-1 rounded border border-[var(--color-danger-border)] text-[var(--color-danger-text)]"
            >
              Cancel pull
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
