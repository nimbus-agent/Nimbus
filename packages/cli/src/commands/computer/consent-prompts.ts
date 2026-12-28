/** The two prompts the owner answers during a computer-use session, and the handlers that answer the gateway's broadcasts (I35). */

import {
  type AskOwner,
  isExplicitApproval,
  type RespondToApproval,
  stringArrayOrEmpty,
} from "../../lib/approval-broadcast.ts";

const list = (v: readonly string[]): string => (v.length === 0 ? "none" : v.join(", "));

/**
 * Render a millisecond duration as a human-scaled string (e.g. `90000` -> `"1m 30s"`). Used
 * ALONGSIDE the raw millisecond figure in {@link formatEnvelopePrompt}, never instead of it — full
 * disclosure means showing the exact value the gateway will enforce, and this is purely a
 * readability aid for a prompt a human must read and act on, often under time pressure.
 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return parts.join(" ");
}

export interface BrowserEnvelopePromptInput {
  readonly lane: "browser";
  readonly sessionId: string;
  readonly navigateOrigins: readonly string[];
  readonly scriptOrigins: readonly string[];
  readonly maxActions: number;
  readonly maxWallClockMs: number;
}

export interface TerminalEnvelopePromptInput {
  readonly lane: "terminal";
  readonly sessionId: string;
  readonly shellId: string;
  readonly cwd: string;
  readonly maxActions: number;
  readonly maxWallClockMs: number;
}

/**
 * A UNION on `lane`, not one shape with per-lane optional fields.
 *
 * The two lanes grant completely different things — origin lists versus a shell in a directory —
 * and an optional-field shape would compile while rendering a prompt describing a grant that is not
 * the one being requested. On this surface that is not a cosmetic bug: the prompt IS the boundary.
 */
export type EnvelopePromptInput = BrowserEnvelopePromptInput | TerminalEnvelopePromptInput;

/**
 * Render the SESSION-ENVELOPE prompt (`computer.envelopeRequest`) — one of the two prompt kinds
 * this command answers.
 *
 * Every field here is something the OWNER is choosing to grant up front, for the life of the whole
 * session: the lane, and the FULL origin lists — never elided, never summarised as "3 origins",
 * because the owner must see exactly what is approved, not a count of it. There is deliberately no
 * mention of "the model" anywhere in this render: an envelope is granted before any model utterance
 * exists to describe, and conflating the two prompt kinds' vocabulary is exactly the flattening this
 * design depends on not happening. See {@link formatActionPrompt} for the other kind.
 */
export function formatEnvelopePrompt(p: EnvelopePromptInput): string {
  const bounds = [
    `  max actions:    ${p.maxActions}`,
    `  time limit:     ${p.maxWallClockMs} ms (${formatDuration(p.maxWallClockMs)})`,
  ];
  if (p.lane === "terminal") {
    return [
      "=== Open a computer-use session? ===",
      `  session:        ${p.sessionId}`,
      "  lane:           terminal",
      `  shell:          ${p.shellId}`,
      `  directory:      ${p.cwd}`,
      // Stated because it bounds the blast radius and because a reader would otherwise
      // assume the opposite: a shell that can reach the network is a different grant
      // entirely, and the owner must know which one they are giving.
      "  network:        NONE (including localhost)",
      "  every command:  shown to you in full and approved individually before it runs",
      ...bounds,
    ].join("\n");
  }
  return [
    "=== Open a computer-use session? ===",
    `  session:        ${p.sessionId}`,
    "  lane:           browser",
    `  navigate to:    ${list(p.navigateOrigins)}`,
    `  scripts reach:  ${list(p.scriptOrigins)}`,
    ...bounds,
  ].join("\n");
}

export interface ActionPromptInput {
  readonly sessionId: string;
  readonly seq: number;
  readonly kind: string;
  readonly observedTarget: string;
  readonly classification: string;
  readonly why: string;
  readonly actionsUsed: number;
  readonly maxActions: number;
  readonly modelDescription: string | null;
}

/**
 * Render the PER-ACTION prompt (`computer.actionRequest`) — the second prompt kind, and visibly a
 * different thing from {@link formatEnvelopePrompt}: a different heading marker (`---` rather than
 * `===`), a different vocabulary ("approve this action" rather than "open a session"), and —
 * load-bearing — two clearly separated lines that must never be allowed to blur into one:
 *
 *   - "gateway observed" is a FACT the gateway computed from the live DOM, independent of anything
 *     the model said;
 *   - "model said" is a CLAIM the model made about its own intent, explicitly labelled UNTRUSTED.
 *
 * The whole design rests on the human reading those as two different kinds of information. Do not
 * "simplify" this by merging them onto one line or dropping the label — that is the exact failure
 * this render exists to prevent.
 */
export function formatActionPrompt(p: ActionPromptInput): string {
  return [
    "--- Approve this computer-use action? ---",
    `  action:            ${p.kind}  (#${p.seq}, ${p.actionsUsed}/${p.maxActions} actions used)`,
    `  gateway observed:  ${p.observedTarget}  [${p.classification}: ${p.why}]`,
    `  model said (UNTRUSTED — a claim, not a fact): ${p.modelDescription ?? "(none)"}`,
  ].join("\n");
}

/**
 * What a `computer.envelopeRequest` broadcast carries, as WIRE shape rather than as the prompt
 * type: `lane` is a bare `string` here because the value arrives from the socket and has not been
 * narrowed yet, and every field is validated before the renderer sees it.
 */
type EnvelopeBroadcast = {
  requestId?: string;
  sessionId?: string;
  lane?: string;
  navigateOrigins?: unknown;
  scriptOrigins?: unknown;
  shellId?: string;
  cwd?: string;
  maxActions?: number;
  maxWallClockMs?: number;
};

/**
 * Answer one `computer.envelopeRequest` broadcast.
 *
 * Mirrors `exec.ts`'s `handleApprovalBroadcast`: every field, including nested arrays, is validated
 * before `formatEnvelopePrompt` ever sees it, so a malformed broadcast renders a safe fallback and
 * still reaches `respond` — never throws first and leaves the gate to time out a request the owner
 * never saw. A broadcast with no usable `requestId` is ignored rather than answered, since replying
 * to an unknown id could at best do nothing and at worst answer a different prompt.
 */
export async function handleEnvelopeBroadcast(
  params: unknown,
  ask: AskOwner,
  respond: RespondToApproval,
): Promise<void> {
  const p = (params ?? {}) as EnvelopeBroadcast;
  if (typeof p.requestId !== "string" || p.requestId === "") return;
  const sessionId = typeof p.sessionId === "string" ? p.sessionId : "unknown";
  const maxActions = typeof p.maxActions === "number" ? p.maxActions : 0;
  const maxWallClockMs = typeof p.maxWallClockMs === "number" ? p.maxWallClockMs : 0;

  // An UNRECOGNISED lane is DENIED without asking, and that is the important branch. Falling back
  // to the browser render — the obvious alternative — would show the owner a prompt describing a
  // grant that is not the one being requested: "navigate to: none", no shell, no directory, while
  // the gateway holds something else entirely. Asking a human to approve a thing this command
  // cannot describe is worse than refusing it, and a refusal is recoverable while a mistaken
  // approval is not.
  //
  // It still RESPONDS rather than returning silently: leaving the gate to time out would deny by
  // TTL after the owner had been shown nothing at all — the same outcome, reached slower and with
  // no explanation on screen.
  if (p.lane !== "browser" && p.lane !== "terminal") {
    await respond(p.requestId, false);
    return;
  }

  const prompt: EnvelopePromptInput =
    p.lane === "terminal"
      ? {
          lane: "terminal",
          sessionId,
          shellId: typeof p.shellId === "string" ? p.shellId : "unknown",
          cwd: typeof p.cwd === "string" ? p.cwd : "unknown",
          maxActions,
          maxWallClockMs,
        }
      : {
          lane: "browser",
          sessionId,
          navigateOrigins: stringArrayOrEmpty(p.navigateOrigins),
          scriptOrigins: stringArrayOrEmpty(p.scriptOrigins),
          maxActions,
          maxWallClockMs,
        };
  const answer = await ask(formatEnvelopePrompt(prompt));
  await respond(p.requestId, isExplicitApproval(answer));
}

/** What a `computer.actionRequest` broadcast carries. Every field is validated before use. */
type ActionBroadcast = Partial<ActionPromptInput> & { requestId?: string };

/**
 * Answer one `computer.actionRequest` broadcast. Same validate-before-render, ignore-unknown-id
 * shape as {@link handleEnvelopeBroadcast} — see that function's doc comment.
 */
export async function handleActionBroadcast(
  params: unknown,
  ask: AskOwner,
  respond: RespondToApproval,
): Promise<void> {
  const p = (params ?? {}) as ActionBroadcast;
  if (typeof p.requestId !== "string" || p.requestId === "") return;

  const answer = await ask(
    formatActionPrompt({
      sessionId: typeof p.sessionId === "string" ? p.sessionId : "unknown",
      seq: typeof p.seq === "number" ? p.seq : 0,
      kind: typeof p.kind === "string" ? p.kind : "unknown",
      observedTarget: typeof p.observedTarget === "string" ? p.observedTarget : "unknown",
      classification: typeof p.classification === "string" ? p.classification : "unknown",
      why: typeof p.why === "string" ? p.why : "unknown",
      actionsUsed: typeof p.actionsUsed === "number" ? p.actionsUsed : 0,
      maxActions: typeof p.maxActions === "number" ? p.maxActions : 0,
      modelDescription: typeof p.modelDescription === "string" ? p.modelDescription : null,
    }),
  );
  await respond(p.requestId, isExplicitApproval(answer));
}
