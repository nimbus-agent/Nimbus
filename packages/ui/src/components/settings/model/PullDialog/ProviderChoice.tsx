interface ProviderChoiceProps {
  readonly available: Readonly<Record<string, boolean>>;
  readonly provider: "ollama" | "llamacpp";
  readonly noRuntime: boolean;
  readonly onProvider: (provider: "ollama" | "llamacpp") => void;
}

/** A radio button for each runtime that answers, or the line saying none does. */
export function ProviderChoice({
  available,
  provider,
  noRuntime,
  onProvider,
}: ProviderChoiceProps) {
  return (
    <fieldset className="mb-4">
      <legend className="text-sm mb-2">Provider</legend>
      {available.ollama === true && (
        <label className="mr-4 text-sm">
          <input
            type="radio"
            name="provider"
            value="ollama"
            checked={provider === "ollama"}
            onChange={() => onProvider("ollama")}
            aria-label="Ollama"
          />{" "}
          Ollama
        </label>
      )}
      {available.llamacpp === true && (
        <label className="text-sm">
          <input
            type="radio"
            name="provider"
            value="llamacpp"
            checked={provider === "llamacpp"}
            onChange={() => onProvider("llamacpp")}
            aria-label="llama.cpp"
          />{" "}
          llama.cpp
        </label>
      )}
      {noRuntime && (
        <p className="text-sm text-[var(--color-text-muted)]">
          No local model runtime is running. Start Ollama or llama.cpp, then open this again.
        </p>
      )}
    </fieldset>
  );
}
