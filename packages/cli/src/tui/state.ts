import { fenceAfter, takeCompleteBlocks, unfinishedFence, withoutLastNewlines } from "./blocks.ts";
import { type ModelName, placeOf, type TuiEntry } from "./entries.ts";

/** One `consent.request` the owner has not answered yet, reduced to what is shown. */
export interface HitlRequest {
  readonly requestId: string;
  /** The gateway-built prompt, already stripped of terminal control text. */
  readonly prompt: string;
  /** Names the action in the outcome line: its type, or a fixed word when the gateway sent none. */
  readonly label: string;
}

export type TuiMode = "idle" | "submitting" | "streaming" | "awaiting-hitl" | "disconnected";

export type HitlChoice = "approve" | "reject";

export interface TuiState {
  readonly mode: TuiMode;
  /** Goes up at a start, a stop and a disconnect: what settles for an older number is stale. */
  readonly runId: number;
  /** A question was sent and its stream id is not here yet. */
  readonly submitting: boolean;
  /** The run being submitted is a `/standup`, not a question. */
  readonly standup: boolean;
  /** How often `/clear` was used. */
  readonly clears: number;
  readonly activeStreamId: string | null;
  /** Stream actions that came while the id was not here yet: both can be in one read. */
  readonly early: readonly StreamAction[];
  readonly runStartedAt: number;
  /** The part of the answer whose block is not complete. */
  readonly liveBuffer: string;
  /** The code fence open at the start of `liveBuffer`. */
  readonly openFence: string | null;
  /** A block of this answer is printed already. */
  readonly answerStarted: boolean;
  /** Unanswered requests in arrival order; the first is the one on screen. */
  readonly hitlQueue: readonly HitlRequest[];
  /** The choice and the arrival time belong to the first request only. */
  readonly hitlSelected: HitlChoice;
  readonly hitlShownAt: number;
  /** The first request's prompt waits for text that came before it and has no stream id yet. */
  readonly promptHeld: boolean;
  readonly entries: readonly TuiEntry[];
  readonly header: {
    readonly version: string | undefined;
    readonly model: ModelName | undefined;
    /** Calls that have not settled. */
    readonly waiting: number;
    readonly added: boolean;
  };
}

export type TuiAction =
  | { type: "submit"; query: string; at: number }
  | { type: "stream-started"; runId: number; streamId: string; at: number }
  | { type: "stream-token"; streamId: string; text: string }
  | { type: "stream-done"; streamId: string; at: number; model?: ModelName | undefined }
  | { type: "stream-error"; streamId: string; error: string }
  | { type: "hitl-requested"; request: HitlRequest; at: number }
  | { type: "hitl-select"; choice: HitlChoice }
  | { type: "hitl-answered"; requestId: string; approved: boolean; at: number }
  | { type: "note"; text: string }
  | { type: "cancel" }
  | { type: "disconnect" }
  /** The gateway answered the question with an error: the connection is fine. */
  | { type: "refused"; text: string }
  | { type: "reconnect" }
  | {
      type: "header-info";
      version?: string | undefined;
      model?: ModelName | undefined;
      /** More is still to come from the same call. */
      partial?: boolean;
    }
  | { type: "header-due" }
  | { type: "command-output"; command: string; lines: readonly string[] }
  | { type: "standup-start"; at: number }
  | { type: "standup-done"; runId: number; at: number; text?: string; error?: string }
  | { type: "clear" };

type StreamAction = Extract<TuiAction, { type: "stream-token" | "stream-done" | "stream-error" }>;

export const initialTuiState: TuiState = {
  mode: "idle",
  runId: 0,
  submitting: false,
  standup: false,
  clears: 0,
  activeStreamId: null,
  early: [],
  runStartedAt: 0,
  liveBuffer: "",
  openFence: null,
  answerStarted: false,
  hitlQueue: [],
  hitlSelected: "reject",
  hitlShownAt: 0,
  promptHeld: false,
  entries: [],
  header: { version: undefined, model: undefined, waiting: 2, added: false },
};

export function runUnderWay(state: TuiState): boolean {
  return state.submitting || state.activeStreamId !== null;
}

/** The mode of a connected app. */
function connectedMode(state: TuiState): TuiMode {
  if (state.hitlQueue.length > 0) {
    return "awaiting-hitl";
  }
  if (state.submitting) {
    return "submitting";
  }
  return state.activeStreamId === null ? "idle" : "streaming";
}

function settled(state: TuiState): TuiState {
  return state.mode === "disconnected" ? state : { ...state, mode: connectedMode(state) };
}

/** The header is always the first entry, with what is known when the first one is added. */
function withHeader(state: TuiState): TuiState {
  if (state.header.added) {
    return state;
  }
  const { version, model } = state.header;
  return {
    ...state,
    entries: [{ kind: "header", version, model }, ...state.entries],
    header: { ...state.header, added: true },
  };
}

function append(state: TuiState, ...added: TuiEntry[]): TuiState {
  if (added.length === 0) {
    return state;
  }
  const next = withHeader(state);
  return { ...next, entries: [...next.entries, ...added] };
}

function appendAnswer(state: TuiState, text: string, openFence: string | null): TuiState {
  // Blank lines before the first word are not the start of the answer.
  if (!state.answerStarted && text.trim() === "") {
    return state;
  }
  const entry: TuiEntry = { kind: "answer", text, openFence, first: !state.answerStarted };
  return { ...append(state, entry), answerStarted: true };
}

/** Moves the first `end` characters of the text so far into the entries, and keeps a fence they left open. */
function flushLive(state: TuiState, end = state.liveBuffer.length): TuiState {
  if (end === 0) {
    return state;
  }
  const text = state.liveBuffer.slice(0, end);
  const printed = appendAnswer(state, withoutLastNewlines(text), state.openFence);
  return {
    ...printed,
    liveBuffer: state.liveBuffer.slice(end),
    openFence: fenceAfter(text, state.openFence),
  };
}

/** A run that is over takes its open requests with it: the gateway has settled them. */
function endRun(state: TuiState): TuiState {
  return settled({
    ...state,
    submitting: false,
    standup: false,
    activeStreamId: null,
    early: [],
    openFence: null,
    hitlQueue: [],
    promptHeld: false,
  });
}

/** A question, or a `/standup`: what was typed is printed and a new run begins. */
function startRun(state: TuiState, typed: string, at: number, standup: boolean): TuiState {
  const asked = append(state, { kind: "query", text: typed });
  return settled({
    ...asked,
    runId: state.runId + 1,
    submitting: true,
    standup,
    activeStreamId: null,
    early: [],
    runStartedAt: at,
    liveBuffer: "",
    openFence: null,
    answerStarted: false,
  });
}

function streamToken(state: TuiState, text: string): TuiState {
  const taken = takeCompleteBlocks(state.liveBuffer + text, state.openFence);
  const printed = taken.blocks.reduce((s, b) => appendAnswer(s, b.text, b.openFence), state);
  return { ...printed, liveBuffer: taken.rest, openFence: taken.openFence };
}

function metaLine(state: TuiState, at: number, model: ModelName | undefined): string {
  const seconds = `${String(Math.max(0, Math.round((at - state.runStartedAt) / 1000)))}s`;
  const named = model === undefined ? [] : [model.name, placeOf(model)];
  return [...named, seconds].filter((part) => part !== undefined).join(" · ");
}

function streamDone(state: TuiState, at: number, model: ModelName | undefined): TuiState {
  const printed = append(flushLive(state), { kind: "meta", text: metaLine(state, at, model) });
  return endRun(printed);
}

/**
 * Puts the first request's prompt under the text so far, with Reject selected. A code fence whose
 * marker is cut off here waits for its rest: split in two, it would never open or close.
 */
function present(state: TuiState, at: number): TuiState {
  const front = state.hitlQueue[0];
  if (front === undefined) {
    return { ...state, promptHeld: false };
  }
  const end = unfinishedFence(state.liveBuffer, state.openFence);
  const printed = append(flushLive(state, end), {
    kind: "prompt",
    label: front.label,
    text: front.prompt,
  });
  return { ...printed, hitlSelected: "reject", hitlShownAt: at, promptHeld: false };
}

/** The box takes the keys at once, but nothing is approved before its prompt is printed. */
function hold(state: TuiState): TuiState {
  return {
    ...state,
    hitlSelected: "reject",
    hitlShownAt: Number.POSITIVE_INFINITY,
    promptHeld: true,
  };
}

function hitlRequested(state: TuiState, request: HitlRequest, at: number): TuiState {
  const queued = { ...state, hitlQueue: [...state.hitlQueue, request] };
  // A standup has no stream id to wait for: what is early then belongs to a stopped answer.
  const held = state.submitting && !state.standup && state.early.length > 0;
  const show = held ? hold(queued) : present(queued, at);
  const next = state.hitlQueue.length === 0 ? show : queued;
  // A request can be shown to a gateway that was thought gone: it takes the keys.
  return { ...next, mode: "awaiting-hitl" };
}

function outcomeLine(request: HitlRequest, approved: boolean): TuiEntry {
  const text = approved ? `✓ approved ${request.label}` : `✗ rejected ${request.label}`;
  return { kind: "outcome", text };
}

/** The outcome is printed before the next request's prompt. */
function hitlAnswered(state: TuiState, requestId: string, approved: boolean, at: number): TuiState {
  const answered = state.hitlQueue.find((r) => r.requestId === requestId);
  if (answered === undefined) {
    return state;
  }
  const wasFront = state.hitlQueue[0] === answered;
  const rest = state.hitlQueue.filter((r) => r !== answered);
  const printed = append({ ...state, hitlQueue: rest }, outcomeLine(answered, approved));
  return settled(wasFront ? present(printed, at) : printed);
}

/** A request that is still open keeps its box: the standup is not a run of the model. */
function standupDone(
  state: TuiState,
  action: Extract<TuiAction, { type: "standup-done" }>,
): TuiState {
  if (action.runId !== state.runId || !state.standup) {
    return state;
  }
  const { at, text, error } = action;
  const printed =
    error === undefined
      ? append(flushLive(streamToken(state, text ?? "")), {
          kind: "meta",
          text: metaLine(state, at, undefined),
        })
      : append(state, { kind: "error", text: error });
  return settled({ ...printed, submitting: false, standup: false, early: [], openFence: null });
}

/** The conversation starts again: the header alone, and nothing of the last run. */
function clear(state: TuiState): TuiState {
  return withHeader({
    ...state,
    clears: state.clears + 1,
    runId: state.runId + 1,
    entries: [],
    liveBuffer: "",
    openFence: null,
    answerStarted: false,
    header: { ...state.header, added: false },
  });
}

/** A stop: the text so far, the line that says so, and one refusal for each open request. */
function cancel(state: TuiState): TuiState {
  const canceled = state.standup
    ? "(canceled by user) The gateway may still finish the standup in the background."
    : "(canceled by user)";
  const stopped: TuiEntry[] = runUnderWay(state) ? [{ kind: "error", text: canceled }] : [];
  const refused = state.hitlQueue.map((r) => outcomeLine(r, false));
  const printed = append(flushLive(state), ...stopped, ...refused);
  return endRun({ ...printed, runId: state.runId + 1 });
}

function disconnect(state: TuiState): TuiState {
  const lost: TuiEntry[] = runUnderWay(state)
    ? [{ kind: "error", text: "(stopped: the gateway disconnected before this was finished)" }]
    : [];
  const ended = endRun({ ...append(flushLive(state), ...lost), runId: state.runId + 1 });
  return { ...ended, mode: "disconnected" };
}

function headerInfo(
  state: TuiState,
  action: Extract<TuiAction, { type: "header-info" }>,
): TuiState {
  if (state.header.added) {
    return state;
  }
  const next: TuiState = {
    ...state,
    header: {
      ...state.header,
      version: action.version ?? state.header.version,
      model: action.model ?? state.header.model,
      waiting: state.header.waiting - (action.partial === true ? 0 : 1),
    },
  };
  return next.header.waiting > 0 ? next : withHeader(next);
}

/** Stream actions of a run that is no longer the current one change nothing. */
function stream(state: TuiState, action: StreamAction): TuiState {
  if (state.submitting) {
    return { ...state, early: [...state.early, action] };
  }
  if (state.activeStreamId !== action.streamId) {
    return state;
  }
  switch (action.type) {
    case "stream-token":
      return streamToken(state, action.text);
    case "stream-done":
      return streamDone(state, action.at, action.model);
    case "stream-error":
      return endRun(append(flushLive(state), { kind: "error", text: action.error }));
  }
}

function streamStarted(
  state: TuiState,
  { runId, streamId, at }: Extract<TuiAction, { type: "stream-started" }>,
): TuiState {
  if (runId !== state.runId || !state.submitting) {
    return state;
  }
  const started = settled({ ...state, submitting: false, activeStreamId: streamId, early: [] });
  const replayed = state.early.reduce((next, action) => stream(next, action), started);
  return replayed.promptHeld ? present(replayed, at) : replayed;
}

type Reducers = {
  readonly [T in TuiAction["type"]]: (
    state: TuiState,
    action: Extract<TuiAction, { type: T }>,
  ) => TuiState;
};

const REDUCERS: Reducers = {
  submit: (s, a) => startRun(s, a.query, a.at, false),
  "standup-start": (s, a) => startRun(s, "/standup", a.at, true),
  "standup-done": (s, a) => standupDone(s, a),
  "command-output": (s, a) =>
    append(s, { kind: "query", text: `/${a.command}` }, { kind: "listing", lines: a.lines }),
  clear: (s) => clear(s),
  "stream-started": (s, a) => streamStarted(s, a),
  "stream-token": stream,
  "stream-done": stream,
  "stream-error": stream,
  "hitl-requested": (s, a) => hitlRequested(s, a.request, a.at),
  "hitl-select": (s, a) => ({ ...s, hitlSelected: a.choice }),
  "hitl-answered": (s, a) => hitlAnswered(s, a.requestId, a.approved, a.at),
  note: (s, a) => append(s, { kind: "error", text: a.text }),
  cancel: (s) => cancel(s),
  disconnect: (s) => disconnect(s),
  refused: (s, a) => endRun(append(flushLive(s), { kind: "error", text: a.text })),
  reconnect: (s) => (s.mode === "disconnected" ? { ...s, mode: connectedMode(s) } : s),
  "header-info": (s, a) => headerInfo(s, a),
  "header-due": (s) => withHeader(s),
};

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  const reduce = REDUCERS[action.type] as (s: TuiState, a: TuiAction) => TuiState;
  return reduce(state, action);
}
