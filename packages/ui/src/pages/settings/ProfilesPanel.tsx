import { PanelError } from "../../components/settings/PanelError";
import { PanelHeader } from "../../components/settings/PanelHeader";
import { StaleChip } from "../../components/settings/StaleChip";
import { switchNoticeText } from "../../lib/profile-switch";
import { useProfiles } from "./ProfilesPanel/useProfiles";
import { CreateProfileDialog, ProfileList } from "./ProfilesPanel/views";

export function ProfilesPanel() {
  const {
    profiles,
    active,
    actionInFlight,
    listLoaded,
    fetchError,
    switchNotice,
    switchError,
    createOpen,
    setCreateOpen,
    newName,
    setNewName,
    confirm,
    offline,
    writeDisabled,
    refresh,
    onCreate,
    onSwitch,
    onDelete,
  } = useProfiles();

  return (
    <section className="p-6 space-y-6">
      <PanelHeader
        title="Profiles"
        description="Named sets of settings and role packs. All profiles share the same accounts and indexed data."
        livePill={offline ? <StaleChip /> : undefined}
      />
      {fetchError !== null && (
        <PanelError message={`Failed to load profiles: ${fetchError}`} onRetry={refresh} />
      )}
      {switchError !== null && <PanelError message={`Failed to switch profile: ${switchError}`} />}
      {switchNotice !== null && (
        <output
          data-testid="profile-switch-notice"
          className="block p-3 text-sm rounded-md border border-[var(--color-border)] bg-[var(--color-bg-subtle)]"
        >
          {switchNoticeText(switchNotice)}
        </output>
      )}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          disabled={writeDisabled}
          className="px-3 py-1 rounded border border-[var(--color-border)] disabled:opacity-50"
        >
          Create…
        </button>
      </div>
      <ProfileList
        profiles={profiles}
        active={active}
        listLoaded={listLoaded}
        writeDisabled={writeDisabled}
        onSwitch={onSwitch}
        onDelete={onDelete}
      />

      {createOpen && (
        <CreateProfileDialog
          name={newName}
          busy={actionInFlight}
          onName={setNewName}
          onCancel={() => {
            setCreateOpen(false);
            setNewName("");
          }}
          onCreate={onCreate}
        />
      )}
      {confirm.modal}
    </section>
  );
}
