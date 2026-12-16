import type { LlmTaskType, RouterDecision, RouterStatusResult } from "../../../ipc/types";

const TASK_ORDER: ReadonlyArray<LlmTaskType> = [
  "classification",
  "reasoning",
  "summarisation",
  "agent_step",
];

function routeName(providerId: string, modelName: string): string {
  return `${providerId}/${modelName || providerId}`;
}

/**
 * One task's route. A preferred route that does not answer is shown as down, with the route that
 * actually serves the task: the 2026-12-12 Windows smoke pass read `ollama/qwen3:14b prefer-local`
 * for every task while Ollama was stopped and Gemini answered.
 */
function DecisionLine({ decision: d }: { readonly decision: RouterDecision }) {
  const down = d.isAvailable === false;
  return (
    <div>
      <div
        className={down ? "font-medium line-through text-[var(--color-text-muted)]" : "font-medium"}
      >
        {routeName(d.providerId, d.modelName)}
        <span className="ml-2 text-xs font-normal text-[var(--color-text-muted)] no-underline">
          {d.reason}
        </span>
      </div>
      {down && (
        <div className="text-xs text-[var(--color-danger-text)]">
          {d.fallback === undefined
            ? "Not reachable, and no other route is available."
            : `Not reachable; using ${routeName(d.fallback.providerId, d.fallback.modelName)}.`}
        </div>
      )}
    </div>
  );
}

interface Props {
  readonly status: RouterStatusResult;
}

export function RouterStatus({ status }: Props) {
  const keys = Object.keys(status.decisions) as LlmTaskType[];
  if (keys.length === 0) {
    return (
      <div className="p-4 text-sm text-[var(--color-text-muted)] rounded-md border border-[var(--color-border)]">
        Router has not been queried yet.
      </div>
    );
  }
  const rows = TASK_ORDER.filter((t) => t in status.decisions);
  return (
    <div
      data-testid="router-status"
      className="grid grid-cols-1 md:grid-cols-2 gap-2 rounded-md border border-[var(--color-border)] p-3"
    >
      {rows.map((t) => {
        const d = status.decisions[t];
        return (
          <div key={t} className="text-sm">
            <div className="text-xs uppercase tracking-wide text-[var(--color-text-muted)]">
              {t}
            </div>
            {d === undefined ? (
              <div className="text-[var(--color-text-muted)]">no provider available</div>
            ) : (
              <DecisionLine decision={d} />
            )}
          </div>
        );
      })}
    </div>
  );
}
