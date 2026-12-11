import type { StateCreator } from "zustand";
import type { ProfileListResult, ProfileSummary } from "../../ipc/types";

/**
 * What happened to the last profile switch (Phase 9 slice 5b, B1 S4-F8). `now`, `afterApprovals`
 * and `manual` come from the shell's `profile://switched`; `set` is the panel's own note when the
 * switch answered before any event; `applied` follows the reconnect after a `now` restart.
 */
export type ProfileSwitchRestart = "now" | "afterApprovals" | "manual" | "set" | "applied";

export interface ProfileSwitchNotice {
  readonly name: string;
  readonly restart: ProfileSwitchRestart;
}

export interface ProfileSlice {
  readonly switchNotice: ProfileSwitchNotice | null;
  setSwitchNotice: (n: ProfileSwitchNotice | null) => void;
  readonly active: string | null;
  readonly profiles: ReadonlyArray<ProfileSummary>;
  readonly lastFetchAt: number | null;
  readonly actionInFlight: boolean;
  setProfileList: (r: ProfileListResult) => void;
  setActiveProfileOptimistic: (name: string) => void;
  setProfileActionInFlight: (v: boolean) => void;
}

export const createProfileSlice: StateCreator<ProfileSlice, [], [], ProfileSlice> = (set) => ({
  switchNotice: null,
  setSwitchNotice: (n) => set({ switchNotice: n }),
  active: null,
  profiles: [],
  lastFetchAt: null,
  actionInFlight: false,
  setProfileList: (r) =>
    set({
      profiles: r.profiles,
      active: r.active,
      lastFetchAt: Date.now(),
    }),
  setActiveProfileOptimistic: (name) => set({ active: name }),
  setProfileActionInFlight: (v) => set({ actionInFlight: v }),
});
