import type { StateCreator } from "zustand";

export interface QuickQuerySlice {
  readonly streamId: string | null;
  readonly tokens: readonly string[];
  readonly modelLabel: string | null;
  readonly doneAt: number | null;
  /** Why there is no answer, or no whole one. */
  readonly answerError: string | null;
  startStream: (streamId: string) => void;
  appendToken: (streamId: string, token: string) => void;
  markDone: (streamId: string, modelLabel: string) => void;
  markFailed: (answerError: string) => void;
  reset: () => void;
}

const NO_ANSWER = { streamId: null, tokens: [], modelLabel: null, doneAt: null, answerError: null };

export const createQuickQuerySlice: StateCreator<QuickQuerySlice, [], [], QuickQuerySlice> = (
  set,
) => ({
  ...NO_ANSWER,
  startStream: (streamId) => set({ ...NO_ANSWER, streamId }),
  appendToken: (streamId, token) =>
    set((state) => (state.streamId === streamId ? { tokens: [...state.tokens, token] } : {})),
  markDone: (streamId, modelLabel) =>
    set((state) => (state.streamId === streamId ? { modelLabel, doneAt: Date.now() } : {})),
  markFailed: (answerError) => set({ answerError }),
  reset: () => set(NO_ANSWER),
});
