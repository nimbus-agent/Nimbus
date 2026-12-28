/**
 * The one copy of the state. Several keys, or a request and a key, can come before React draws
 * again, so every handler asks here at the moment it acts.
 */
import { initialTuiState, type TuiAction, type TuiState, tuiReducer } from "./state.ts";

export interface TuiStore {
  readonly getState: () => TuiState;
  readonly dispatch: (action: TuiAction) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createTuiStore(initial: TuiState = initialTuiState): TuiStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch: (action) => {
      const next = tuiReducer(state, action);
      if (next === state) {
        return;
      }
      state = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
