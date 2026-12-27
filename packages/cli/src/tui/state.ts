/** One `consent.request` the owner has not answered yet, reduced to what the banner shows. */
export interface HitlRequest {
  readonly requestId: string;
  /** The gateway-built prompt, already stripped of terminal control text. */
  readonly prompt: string;
  /** Names the action in the outcome line: its type, or a fixed word when the gateway sent none. */
  readonly label: string;
}

export type TuiMode = "idle" | "streaming" | "awaiting-hitl" | "disconnected";

export interface TuiState {
  mode: TuiMode;
  activeStreamId: string | null;
  liveBuffer: string;
  /** Unanswered requests in arrival order; the first is the one on screen. */
  hitlQueue: readonly HitlRequest[];
  lastError: string | null;
}

export type TuiAction =
  | { type: "submit"; streamId: string; query: string }
  | { type: "stream-token"; streamId: string; text: string }
  | { type: "stream-done"; streamId: string }
  | { type: "stream-error"; streamId: string; error: string }
  | { type: "hitl-requested"; request: HitlRequest }
  | { type: "hitl-answered"; requestId: string }
  | { type: "cancel" }
  | { type: "disconnect" }
  | { type: "reconnect" }
  | { type: "flush-live" };

export const initialTuiState: TuiState = {
  mode: "idle",
  activeStreamId: null,
  liveBuffer: "",
  hitlQueue: [],
  lastError: null,
};

/** Drops an answered request; the last one hands the keys back to the stream, if one still runs. */
function answerRequest(state: TuiState, requestId: string): TuiState {
  const hitlQueue = state.hitlQueue.filter((r) => r.requestId !== requestId);
  if (hitlQueue.length === state.hitlQueue.length) {
    return state;
  }
  if (hitlQueue.length > 0) {
    return { ...state, hitlQueue };
  }
  return {
    ...state,
    mode: state.activeStreamId === null ? "idle" : "streaming",
    hitlQueue,
  };
}

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case "submit":
      return {
        ...state,
        // A request can arrive before the reply that carries the stream id; its banner keeps the keys.
        mode: state.hitlQueue.length > 0 ? "awaiting-hitl" : "streaming",
        activeStreamId: action.streamId,
        liveBuffer: "",
        lastError: null,
      };

    case "stream-token":
      if (state.activeStreamId !== action.streamId) {
        return state;
      }
      return { ...state, liveBuffer: state.liveBuffer + action.text };

    case "stream-done":
      if (state.activeStreamId !== action.streamId) {
        return state;
      }
      // The gateway has settled every request of a finished run (answered, or timed out as refused).
      return { ...state, mode: "idle", activeStreamId: null, hitlQueue: [] };

    case "stream-error":
      if (state.activeStreamId !== action.streamId) {
        return state;
      }
      return {
        ...state,
        mode: "idle",
        activeStreamId: null,
        hitlQueue: [],
        lastError: action.error,
      };

    case "hitl-requested":
      return {
        ...state,
        mode: "awaiting-hitl",
        hitlQueue: [...state.hitlQueue, action.request],
      };

    case "hitl-answered":
      return answerRequest(state, action.requestId);

    case "cancel":
      return {
        ...state,
        mode: state.hitlQueue.length > 0 ? "awaiting-hitl" : "idle",
        activeStreamId: null,
      };

    case "disconnect":
      return {
        ...state,
        mode: "disconnected",
        activeStreamId: null,
        hitlQueue: [],
      };

    case "reconnect":
      return { ...state, mode: "idle" };

    case "flush-live":
      return { ...state, liveBuffer: "", lastError: null };

    default: {
      action satisfies never;
      return state;
    }
  }
}
