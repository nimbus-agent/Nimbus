/** The profile list and the dialog that creates a profile. */

import { useModal } from "../../../hooks/useModal";
import type { ProfileSummary } from "../../../ipc/types";
import { DEFAULT_PROFILE, type useProfiles } from "./useProfiles";

export function ProfileList({
  profiles,
  active,
  listLoaded,
  writeDisabled,
  onSwitch,
  onDelete,
}: Readonly<
  Pick<
    ReturnType<typeof useProfiles>,
    "profiles" | "active" | "listLoaded" | "writeDisabled" | "onSwitch" | "onDelete"
  >
>) {
  return (
    <ul className="divide-y divide-[var(--color-border)] border border-[var(--color-border)] rounded-md">
      {/* The base `nimbus.toml`: active when no named profile is, and never deletable. The
          2026-12-12 Windows smoke pass found no way back to it from the app. */}
      <li data-testid="profile-row" className="flex items-center justify-between px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="font-medium">{DEFAULT_PROFILE}</span>
          <span className="text-xs text-[var(--color-fg-muted)]">nimbus.toml</span>
          {listLoaded && active === null && (
            <span className="text-xs rounded-full px-2 py-0.5 bg-[var(--color-accent-bg)] text-[var(--color-accent)]">
              active
            </span>
          )}
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            aria-label={`Switch to ${DEFAULT_PROFILE}`}
            onClick={() => onSwitch(DEFAULT_PROFILE)}
            disabled={writeDisabled || !listLoaded || active === null}
            className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
          >
            Switch
          </button>
        </div>
      </li>
      {profiles.map((p: ProfileSummary) => (
        <li
          key={p.name}
          data-testid="profile-row"
          className="flex items-center justify-between px-4 py-3"
        >
          <div className="flex items-center gap-2">
            <span className="font-medium">{p.name}</span>
            {p.name === active && (
              <span className="text-xs rounded-full px-2 py-0.5 bg-[var(--color-accent-bg)] text-[var(--color-accent)]">
                active
              </span>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              aria-label={`Switch to ${p.name}`}
              onClick={() => onSwitch(p.name)}
              disabled={writeDisabled || p.name === active}
              className="px-2 py-1 text-sm rounded border border-[var(--color-border)] disabled:opacity-50"
            >
              Switch
            </button>
            <button
              type="button"
              aria-label={`Delete ${p.name}`}
              onClick={() => onDelete(p.name)}
              disabled={writeDisabled || p.name === active}
              className="px-2 py-1 text-sm rounded border border-[var(--color-danger-border)] text-[var(--color-danger-text)] disabled:opacity-50"
            >
              Delete
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function CreateProfileDialog({
  name,
  busy,
  onName,
  onCancel,
  onCreate,
}: {
  readonly name: string;
  readonly busy: boolean;
  readonly onName: (name: string) => void;
  readonly onCancel: () => void;
  readonly onCreate: () => void;
}) {
  const dialogRef = useModal(onCancel);
  return (
    <dialog
      ref={dialogRef}
      open
      aria-modal="true"
      aria-label="Create profile"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 border-0 max-w-none max-h-none w-full h-full m-0"
    >
      <div className="bg-[var(--color-bg)] rounded-md p-6 w-[420px] border border-[var(--color-border)]">
        <h3 className="text-lg font-semibold mb-2">Create profile</h3>
        <label className="text-sm block mb-2" htmlFor="new-profile-name">
          Profile name
        </label>
        <input
          id="new-profile-name"
          type="text"
          value={name}
          onChange={(e) => onName(e.target.value)}
          className="w-full px-3 py-2 rounded border border-[var(--color-border)] bg-[var(--color-bg-subtle)] mb-4"
        />
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1 rounded border border-[var(--color-border)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onCreate}
            disabled={name.trim() === "" || busy}
            className="px-3 py-1 rounded bg-[var(--color-accent)] text-[var(--color-accent-fg)] disabled:opacity-50"
          >
            Create
          </button>
        </div>
      </div>
    </dialog>
  );
}
