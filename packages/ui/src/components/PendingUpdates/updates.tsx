import { useState } from "react";
import { useIpcQuery } from "../../hooks/useIpcQuery";
import { createIpcClient } from "../../ipc/client";
import type { AvailableUpdateUi, UpdateApplyResultUi } from "./types";

function formatApplyResult(applyResult: {
  readonly id: string;
  readonly result: UpdateApplyResultUi;
}): string {
  if (applyResult.result.applied) {
    return `Updated ${applyResult.id}`;
  }
  const hintSuffix = applyResult.result.hint === undefined ? "" : ` — ${applyResult.result.hint}`;
  return `Update failed: ${applyResult.result.reason}${hintSuffix}`;
}

/** The extension updates on offer, and applying one. */
export function useExtensionUpdates(offline: boolean, pollIntervalMs: number) {
  const { data, error, refetch } = useIpcQuery<AvailableUpdateUi[]>(
    "extension.checkForUpdates",
    pollIntervalMs,
    undefined,
    { enabled: !offline },
  );
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyResult, setApplyResult] = useState<{
    id: string;
    result: UpdateApplyResultUi;
  } | null>(null);
  const [inFlight, setInFlight] = useState<string | null>(null);

  const list: AvailableUpdateUi[] = Array.isArray(data) ? data : [];

  async function handleApply(id: string, toVersion: string): Promise<void> {
    setApplyError(null);
    setApplyResult(null);
    setInFlight(id);
    try {
      const res = await createIpcClient().call<UpdateApplyResultUi>("extension.update", {
        id,
        toVersion,
      });
      setApplyResult({ id, result: res });
      refetch();
    } catch (e) {
      setApplyError(e instanceof Error ? e.message : String(e));
    } finally {
      setInFlight(null);
    }
  }

  return { list, error, applyError, applyResult, inFlight, handleApply };
}

export function UpdatesSection({
  list,
  applyError,
  applyResult,
  inFlight,
  handleApply,
}: Readonly<ReturnType<typeof useExtensionUpdates>>) {
  return (
    <section
      data-testid="pending-updates"
      className="border rounded p-4 bg-[var(--color-warning-bg)] border-[var(--color-warning-border)] flex flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Pending updates</h2>
      {applyError !== null && (
        <p className="text-[var(--color-danger-text)] text-sm" data-testid="apply-error">
          {applyError}
        </p>
      )}
      {applyResult !== null && (
        <p
          className={`text-sm ${applyResult.result.applied ? "text-[var(--color-ok)]" : "text-[var(--color-danger-text)]"}`}
          data-testid={`apply-result-${applyResult.id}`}
        >
          {formatApplyResult(applyResult)}
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {list.map((u) => {
          const actionable = u.verificationStatus === "verified";
          const isInFlight = inFlight === u.id;
          return (
            <li
              key={u.id}
              data-testid={`pending-update-row-${u.id}`}
              className="flex items-center justify-between gap-3 border-b border-[var(--color-warning-border)] pb-2"
            >
              <div className="flex flex-col">
                <span className="font-mono text-sm">
                  <strong>{u.displayName}</strong>{" "}
                  <span className="text-[var(--color-fg-muted)]">
                    {u.fromVersion} → {u.toVersion}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-fg-muted)] flex items-center gap-2">
                  <span className="px-1.5 py-0.5 rounded bg-[var(--color-border)]">
                    {u.channel}
                  </span>
                  {u.verificationStatus === "verified" && (
                    <span className="text-[var(--color-ok)]">signature verified</span>
                  )}
                  <span
                    data-testid={`publisher-badge-${u.id}`}
                    className={
                      u.verifiedPublisher == null
                        ? "text-[var(--color-fg-muted)]"
                        : "text-[var(--color-ok)]"
                    }
                  >
                    {u.verifiedPublisher == null
                      ? "Unverified publisher"
                      : `Verified publisher @${u.verifiedPublisher.github}`}
                  </span>
                  {u.verificationStatus === "publisher_key_conflict" && (
                    <span
                      data-testid={`key-conflict-${u.id}`}
                      className="px-1.5 py-0.5 rounded bg-[var(--color-warning-bg)] text-[var(--color-warning-text)]"
                    >
                      publisher key changed — not applied
                    </span>
                  )}
                  {u.verificationStatus === "signature_failed" && (
                    <span
                      data-testid={`signature-failed-${u.id}`}
                      className="px-1.5 py-0.5 rounded bg-[var(--color-danger-bg)] text-[var(--color-danger-text)]"
                    >
                      signature failed — contact publisher
                    </span>
                  )}
                </span>
                {typeof u.qualityChange?.text === "string" && (
                  <span
                    className="text-xs text-[var(--color-fg-muted)]"
                    data-testid={`quality-change-${u.id}`}
                  >
                    {u.qualityChange.text}
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-label={`Update ${u.id} to ${u.toVersion}`}
                data-testid={`update-button-${u.id}`}
                disabled={!actionable || isInFlight}
                onClick={() => {
                  void handleApply(u.id, u.toVersion);
                }}
                className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] text-sm disabled:opacity-40"
              >
                {isInFlight ? "Updating…" : "Update"}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
