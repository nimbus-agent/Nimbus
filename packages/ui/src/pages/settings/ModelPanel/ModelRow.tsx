/** One installed model: load or unload it, or make it a task type's default. */

import type { LlmModelInfo, LlmTaskType } from "../../../ipc/types";

const TASK_OPTIONS: ReadonlyArray<{ value: "" | LlmTaskType; label: string }> = [
  { value: "", label: "Set default for…" },
  { value: "classification", label: "classification" },
  { value: "reasoning", label: "reasoning" },
  { value: "summarisation", label: "summarisation" },
  { value: "agent_step", label: "agent_step" },
];

interface ModelRowProps {
  readonly model: LlmModelInfo;
  readonly loaded: boolean;
  readonly busy: boolean;
  readonly writeDisabled: boolean;
  readonly onLoad: (m: LlmModelInfo) => void;
  readonly onUnload: (m: LlmModelInfo) => void;
  readonly onSetDefault: (m: LlmModelInfo, taskType: LlmTaskType) => Promise<void>;
}

export function ModelRow({
  model: m,
  loaded,
  busy,
  writeDisabled,
  onLoad,
  onUnload,
  onSetDefault,
}: ModelRowProps) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="font-medium w-64 truncate">{m.modelName}</span>
      <span className="text-xs text-[var(--color-text-muted)] w-20">{m.provider}</span>
      {loaded ? (
        <button
          type="button"
          disabled={writeDisabled || busy || m.provider === "remote"}
          onClick={() => onUnload(m)}
          aria-label={`Unload ${m.modelName}`}
          className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Unload
        </button>
      ) : (
        <button
          type="button"
          disabled={writeDisabled || busy || m.provider === "remote"}
          onClick={() => onLoad(m)}
          aria-label={`Load ${m.modelName}`}
          className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Load
        </button>
      )}
      <select
        defaultValue=""
        disabled={writeDisabled}
        onChange={(e) => {
          const t = e.target.value;
          if (t === "") return;
          onSetDefault(m, t as LlmTaskType).catch(() => undefined);
          e.target.value = "";
        }}
        aria-label={`${m.modelName} default-for`}
        className="px-2 py-1 text-sm rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)] disabled:opacity-50"
      >
        {TASK_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </li>
  );
}
