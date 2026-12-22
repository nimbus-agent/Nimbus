import { useState } from "react";
import { useIpcQuery } from "../../hooks/useIpcQuery";
import { createIpcClient } from "../../ipc/client";
import type { MigrationListUi, MigrationRowUi } from "./types";

/** The rows that need the owner: awaiting an answer, or failed. Anything malformed is dropped. */
function actionableMigrations(data: unknown): MigrationRowUi[] {
  if (data === null || typeof data !== "object") return [];
  const rows = (data as { migrations?: unknown }).migrations;
  if (!Array.isArray(rows)) return [];
  return rows.filter((r): r is MigrationRowUi => {
    if (r === null || typeof r !== "object") return false;
    const rec = r as Record<string, unknown>;
    const optionalText = (v: unknown): boolean =>
      v === null || v === undefined || typeof v === "string";
    return (
      typeof rec["id"] === "string" &&
      typeof rec["legacyServiceId"] === "string" &&
      typeof rec["extensionId"] === "string" &&
      optionalText(rec["version"]) &&
      optionalText(rec["error"]) &&
      (rec["state"] === "awaiting_approval" || rec["state"] === "failed")
    );
  });
}

const MIGRATE_RETRY_CMD = "`nimbus connector migrate retry`";

/**
 * The step a failed migration row names after its error, mirroring the CLI's `migrate list` and
 * `nimbus doctor` (`namesApproveStep` in packages/cli/src/commands/extension-doctor-format.ts). A
 * stale-grant row's error already ends with "run `nimbus extension approve <id>` to resume sync",
 * and re-approving resumes the sync by itself, so the error's own approve step is the only one
 * shown; an error that already names `migrate retry` gets nothing added either. The gateway pins
 * the approve wording (register-extension-sync.test.ts).
 */
function failedMigrationNextStep(error: string | null): string {
  const namesItsOwnStep =
    error !== null &&
    (error.includes("`nimbus extension approve ") || error.includes(MIGRATE_RETRY_CMD));
  return namesItsOwnStep ? "" : ` Run ${MIGRATE_RETRY_CMD} in a terminal.`;
}

/** The migrations waiting on the owner, and keeping one as a signed extension. */
export function useMigrations(offline: boolean, pollIntervalMs: number) {
  const { data: migrationData, refetch: refetchMigrations } = useIpcQuery<MigrationListUi>(
    "migration.list",
    pollIntervalMs,
    undefined,
    { enabled: !offline },
  );
  const migrations = actionableMigrations(migrationData);
  const [migrationError, setMigrationError] = useState<{ id: string; message: string } | null>(
    null,
  );
  const [keeping, setKeeping] = useState<string | null>(null);

  // `migration.accept` blocks until the owner answers the `extension.migrate` prompt (it is in the
  // bridge's NO_TIMEOUT_METHODS), so `keeping` is the pending state for as long as that takes. The
  // params are `{ id }` and nothing else (I46): the desktop never names a package, a registry or a
  // permission. A refusal arrives as an already-redacted error message.
  // `migration.accept` blocks until the owner answers the `extension.migrate` prompt (it is in the
  // bridge's NO_TIMEOUT_METHODS), so `keeping` is the pending state for as long as that takes. The
  // params are `{ id }` and nothing else (I46): the desktop never names a package, a registry or a
  // permission. A refusal arrives as an already-redacted error message.
  async function handleKeep(id: string): Promise<void> {
    setMigrationError(null);
    setKeeping(id);
    try {
      await createIpcClient().call<MigrationRowUi>("migration.accept", { id });
    } catch (e) {
      setMigrationError({ id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setKeeping(null);
      refetchMigrations();
    }
  }

  // A refusal belongs to the row it was raised for: once that row is gone, or shows its own failure
  // text, the message is stale and is not shown.
  const refusedRow = migrations.find((m) => m.id === migrationError?.id);
  const shownMigrationError =
    refusedRow?.state === "awaiting_approval" ? (migrationError?.message ?? null) : null;

  return { migrations, keeping, shownMigrationError, handleKeep };
}

export function MigrationsSection({
  migrations,
  keeping,
  shownMigrationError,
  handleKeep,
}: ReturnType<typeof useMigrations>) {
  return (
    <section
      data-testid="pending-migrations"
      className="border rounded p-4 bg-amber-50 border-amber-300 flex flex-col gap-3"
    >
      <h2 className="text-lg font-semibold">Pending migrations</h2>
      {shownMigrationError !== null && (
        <p className="text-red-600 text-sm" role="alert" data-testid="migration-error">
          {shownMigrationError}
        </p>
      )}
      <ul className="flex flex-col gap-2">
        {migrations.map((m) => {
          const isKeeping = keeping === m.id;
          return (
            <li
              key={m.id}
              data-testid={`pending-migration-row-${m.id}`}
              className="flex items-center justify-between gap-3 border-b border-amber-200 pb-2"
            >
              <div className="flex flex-col">
                <span className="font-mono text-sm">
                  <strong>{m.legacyServiceId}</strong>{" "}
                  <span className="text-neutral-600">
                    → {m.extensionId}
                    {m.version === null ? "" : ` ${m.version}`}
                  </span>
                </span>
                {m.state === "failed" ? (
                  <span className="text-xs text-red-600" data-testid={`migration-failed-${m.id}`}>
                    Migration failed: {m.error ?? "unknown error"}.
                    {failedMigrationNextStep(m.error)}
                  </span>
                ) : (
                  <span className="text-xs text-neutral-500">
                    Paused until you keep it as a signed extension.
                  </span>
                )}
                {isKeeping && (
                  <span
                    className="text-xs text-neutral-600"
                    data-testid={`migration-waiting-${m.id}`}
                  >
                    Waiting for your answer in the approval window…
                  </span>
                )}
              </div>
              {m.state === "awaiting_approval" && (
                <button
                  type="button"
                  aria-label={`Keep ${m.legacyServiceId} as ${m.extensionId}`}
                  data-testid={`migration-keep-${m.id}`}
                  disabled={keeping !== null}
                  onClick={() => {
                    void handleKeep(m.id);
                  }}
                  className="px-3 py-1 rounded bg-blue-600 text-white text-sm disabled:opacity-40"
                >
                  {isKeeping ? "Waiting…" : "Keep"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
