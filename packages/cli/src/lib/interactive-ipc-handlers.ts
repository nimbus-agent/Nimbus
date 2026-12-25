import { readFileSync } from "node:fs";

import { confirm, isCancel, text } from "@clack/prompts";

import type { IPCClient } from "../ipc-client/index.ts";
import { hasOwnerTerminal, processTty, type TtyState } from "./owner-terminal.ts";

/** `onText` sees each chunk after it is written (a caller tracking whether the stream ended on a newline). */
export function registerAgentChunkStdout(client: IPCClient, onText?: (text: string) => void): void {
  client.onNotification("agent.chunk", (params: unknown) => {
    const t = (params as { text?: string }).text;
    if (typeof t === "string" && t.length > 0) {
      process.stdout.write(t);
      onText?.(t);
    }
  });
}

/** `output` is where the prompt is drawn; absent means stdout. */
type PromptOptions = { message: string; output?: NodeJS.WriteStream };

type ConfirmFn = (opts: PromptOptions) => Promise<boolean | symbol>;

type TextFn = (opts: PromptOptions) => Promise<string | symbol>;

/**
 * Printed when a request that needs a typed confirmation reaches a handler that cannot collect
 * one (`--yes`, a scripted consent file). The write is denied; nothing is approved on the owner's
 * behalf (Phase 9.7 D0a, I53).
 */
export const CONFIRM_TEXT_DENIED_LINE =
  "[consent] this action needs a typed confirmation, which --yes and scripted consent cannot give; denied. Run it interactively.\n";

/** A `consent.request` that carries a non-empty `confirmText` is a Wave 4 (type-to-confirm) request. */
function confirmTextOf(p: { confirmText?: unknown }): string | undefined {
  return typeof p.confirmText === "string" && p.confirmText.length > 0 ? p.confirmText : undefined;
}

/**
 * Printed when a prompt reaches a process with no interactive terminal (OR-P2-NOTTY backstop): the
 * request is declined at once, reported as the CLI's own `auto` answer, never as the owner's No.
 */
export const NO_TERMINAL_DECLINED_LINE =
  "[consent] this action needs an interactive terminal for owner approval; declined without prompting. Run it in a terminal.\n";

/** A `consent.request` this process can answer: the id is the one field it cannot do without. */
interface ConsentRequest {
  readonly requestId: string;
  readonly prompt?: string;
  readonly confirmText?: unknown;
}

/** What goes back with the request's id. `typed` belongs to a type-to-confirm answer alone. */
interface ConsentAnswer {
  readonly approved: boolean;
  readonly typed?: string;
  readonly answerSource: "human" | "auto" | "script";
}

type Respond = (answer: ConsentAnswer) => Promise<unknown>;

/** Registers a `consent.request` answerer. A request with no id cannot be answered and is ignored. */
function onConsentRequest(
  client: IPCClient,
  answer: (request: ConsentRequest, respond: Respond) => Promise<void>,
): void {
  client.onNotification("consent.request", async (params: unknown) => {
    const p = params as { requestId?: string; prompt?: string; confirmText?: unknown };
    const { requestId } = p;
    if (typeof requestId !== "string") {
      return;
    }
    await answer({ ...p, requestId }, (reply) =>
      client.call("consent.respond", { requestId, ...reply }),
    );
  });
}

/**
 * Answer the Gateway's `consent.request` by asking the person at this terminal.
 *
 * Backstop for OR-P2-NOTTY: commands check for a terminal before they send anything
 * (`lib/owner-terminal.ts`); a request that still arrives with no terminal (stdin or stdout not a
 * TTY) is declined immediately instead of drawing a menu nobody can answer. The check runs only
 * with the real prompt functions: a caller that injects its own (`confirmFn`/`textFn`) answers.
 */
export function registerConsentPromptHandler(
  client: IPCClient,
  confirmFn: ConfirmFn = confirm,
  textFn: TextFn = text,
  tty: TtyState = processTty(),
  transcript?: "stderr",
): void {
  const realPrompts = confirmFn === confirm && textFn === text;
  const drawOn = transcript === "stderr" ? { output: process.stderr } : {};
  onConsentRequest(client, async (p, respond) => {
    if (realPrompts && !hasOwnerTerminal(tty)) {
      process.stderr.write(NO_TERMINAL_DECLINED_LINE);
      await respond({ approved: false, answerSource: "auto" });
      return;
    }
    const message = typeof p.prompt === "string" ? p.prompt : "Approve action?";
    const confirmText = confirmTextOf(p);
    if (confirmText !== undefined) {
      (drawOn.output ?? process.stdout).write(`${message}\n`);
      const answer = await textFn({
        ...drawOn,
        message: `Type exactly ${confirmText} to approve (compared exactly as typed: no trimming, case matters; leave empty to decline):`,
      });
      const typed = isCancel(answer) || typeof answer !== "string" ? "" : answer;
      await respond({ approved: typed !== "", typed, answerSource: "human" });
      return;
    }
    const ok = await confirmFn({ message, ...drawOn });
    const approved = !isCancel(ok) && ok === true;
    await respond({ approved, answerSource: "human" });
  });
}

/**
 * Answer the Gateway's HITL `consent.request` with an approval the caller has ALREADY obtained
 * from the user, so the same removal/export is never confirmed twice.
 *
 * `sourceLabel` names where that approval came from and is echoed on stderr so the transcript
 * still shows an auto-approval happened: `--yes` (the default) for a flag-driven run, or e.g.
 * `confirmed` when an interactive CLI-side prompt already asked the same question. Registering
 * this handler on a client is what turns an otherwise-hanging HITL call into a completed one —
 * without a `consent.request` handler the Gateway's gate never receives `consent.respond` and
 * the request dies on the client's 30s timeout.
 */
export function registerAutoApproveConsentHandler(client: IPCClient, sourceLabel = "--yes"): void {
  onConsentRequest(client, async (p, respond) => {
    if (confirmTextOf(p) !== undefined) {
      process.stderr.write(CONFIRM_TEXT_DENIED_LINE);
      await respond({ approved: false, answerSource: "auto" });
      return;
    }
    const detail = typeof p.prompt === "string" && p.prompt.length > 0 ? p.prompt : p.requestId;
    process.stderr.write(`[${sourceLabel}] auto-approving HITL request: ${detail}\n`);
    await respond({ approved: true, answerSource: "auto" });
  });
}

interface ScriptDecision {
  readonly approved: boolean;
  readonly note?: string;
}

/**
 * `transcript` says where the line naming each scripted decision goes. It is stdout unless the
 * command keeps stdout for a machine-read reply (`--json`), where one extra line breaks the parse.
 */
export function registerScriptConsentHandler(
  client: IPCClient,
  source: string,
  transcript: "stdout" | "stderr" = "stdout",
): void {
  let decisions: ReadonlyArray<ScriptDecision>;
  try {
    const text = readFileSync(source, "utf8");
    decisions = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line, lineIdx) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          throw new Error(
            `--script-consent-source: malformed JSONL on line ${lineIdx + 1}: ${(err as Error).message}`,
          );
        }
        if (typeof parsed !== "object" || parsed === null) {
          throw new Error(
            `--script-consent-source: malformed JSONL on line ${lineIdx + 1}: not an object`,
          );
        }
        const o = parsed as Record<string, unknown>;
        if (typeof o["approved"] !== "boolean") {
          throw new TypeError(
            `--script-consent-source: malformed JSONL on line ${lineIdx + 1}: missing or non-boolean "approved"`,
          );
        }
        return {
          approved: o["approved"],
          ...(typeof o["note"] === "string" ? { note: o["note"] } : {}),
        };
      });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`--script-consent-source: script consent source not found: ${source}`);
    }
    throw err;
  }
  let cursor = 0;
  onConsentRequest(client, async (p, respond) => {
    if (confirmTextOf(p) !== undefined) {
      // Denied without consuming a scripted decision: a script line cannot carry typed text.
      process.stderr.write(CONFIRM_TEXT_DENIED_LINE);
      await respond({ approved: false, answerSource: "script" });
      return;
    }
    if (cursor >= decisions.length) {
      throw new Error(
        `--script-consent-source: no scripted decision for consent request "${p.requestId}" (exhausted at line ${cursor})`,
      );
    }
    const decision = decisions[cursor];
    if (decision === undefined) {
      throw new Error(
        `--script-consent-source: internal error reading decision at cursor ${cursor}`,
      );
    }
    cursor += 1;
    const promptText = typeof p.prompt === "string" ? p.prompt : "(no prompt)";
    const decisionWord = decision.approved ? "approve" : "reject";
    const noteSuffix = decision.note === undefined ? "" : ` — ${decision.note}`;
    (transcript === "stderr" ? process.stderr : process.stdout).write(
      `[consent.request] ${promptText}\n[scripted: ${decisionWord}]${noteSuffix}\n`,
    );
    await respond({ approved: decision.approved, answerSource: "script" });
  });
}

export interface SelectConsentHandlerOptions {
  readonly yes: boolean;
  readonly scriptConsentSource?: string;
}

export function selectConsentHandler(client: IPCClient, opts: SelectConsentHandlerOptions): void {
  if (opts.scriptConsentSource !== undefined && opts.scriptConsentSource.length > 0) {
    if (opts.yes) {
      process.stderr.write(
        "[warn] --script-consent-source overrides --yes; consent decisions come from the JSONL file.\n",
      );
    }
    registerScriptConsentHandler(client, opts.scriptConsentSource);
    return;
  }
  if (opts.yes) {
    registerAutoApproveConsentHandler(client);
    return;
  }
  registerConsentPromptHandler(client);
}

/**
 * How a `withGatewayIpc` connection answers `consent.request` — the complete vocabulary.
 *
 * The point of a closed union here is that it has no member meaning "nobody answers". Every
 * consent behaviour in the CLI is one of these four, and a caller can pick the wrong one but
 * cannot pick none, which is the failure this replaced: a free `onConnect` callback could
 * register nothing at all and the omission was invisible until a gated call hung for 30s.
 *
 *  - `prompt` — ask the operator on this terminal. The default, and what an interactive
 *    `nimbus vault set` wants. Honours `NIMBUS_SCRIPT_CONSENT_SOURCE` so a scripted run does
 *    not need every command to thread a flag through. `transcript: "stderr"` is for a command
 *    whose stdout is a machine-read reply: the prompt and the scripted decision line go to stderr there.
 *  - `human` — ask the operator on this terminal and ONLY there: `NIMBUS_SCRIPT_CONSENT_SOURCE`
 *    is ignored, so the answer is always `answerSource: "human"` (or a decline). For an approval
 *    that must be given by a person, such as `nimbus approvals <id>` (agent door AD2).
 *  - `auto` — the caller ALREADY obtained this approval from the operator, so answering again
 *    would ask the same question twice; `sourceLabel` names where it came from and is echoed
 *    on stderr so the transcript still shows an auto-approval happened.
 *  - `flags` — resolve from the command's own `--yes` / `--script-consent-source` flags.
 */
export type ConsentChoice =
  | { readonly kind: "prompt"; readonly transcript?: "stderr" }
  | { readonly kind: "human" }
  | { readonly kind: "auto"; readonly sourceLabel?: string }
  | { readonly kind: "flags"; readonly yes: boolean; readonly scriptConsentSource?: string };

/**
 * Register the `consent.request` handler a {@link ConsentChoice} names.
 *
 * Deliberately consent ONLY, with no `agent.chunk` sink: a connection that is not running an
 * agent has no business writing agent output to stdout, whereas EVERY connection needs to be
 * able to answer a HITL prompt. The Gateway's consent broker (`ipc/consent.ts`) has no timer —
 * `requestConsent` settles on a response or on disconnect and on nothing else — so a client with
 * no handler does not degrade, it hangs until its own request timeout and then reports a timeout
 * rather than a missing approval.
 */
export function registerConsentFor(
  client: IPCClient,
  choice: ConsentChoice,
  // Test seam for the two interactive prompts; production passes nothing (clack's own).
  prompts: { confirm?: ConfirmFn; text?: TextFn } = {},
): void {
  switch (choice.kind) {
    case "human":
      registerConsentPromptHandler(client, prompts.confirm, prompts.text);
      return;
    case "auto":
      registerAutoApproveConsentHandler(client, choice.sourceLabel);
      return;
    case "flags":
      selectConsentHandler(client, {
        yes: choice.yes,
        ...(choice.scriptConsentSource === undefined
          ? {}
          : { scriptConsentSource: choice.scriptConsentSource }),
      });
      return;
    case "prompt": {
      const scriptSource = process.env["NIMBUS_SCRIPT_CONSENT_SOURCE"];
      if (scriptSource !== undefined && scriptSource.length > 0) {
        registerScriptConsentHandler(client, scriptSource, choice.transcript);
      } else {
        registerConsentPromptHandler(
          client,
          prompts.confirm,
          prompts.text,
          undefined,
          choice.transcript,
        );
      }
      return;
    }
  }
}

/** The `prompt` behaviour on its own, for the bare-client commands that do not use options. */
export function registerDefaultConsentHandler(client: IPCClient): void {
  registerConsentFor(client, { kind: "prompt" });
}

export function registerInteractiveCliIpcHandlers(
  client: IPCClient,
  onText?: (text: string) => void,
): void {
  registerDefaultConsentHandler(client);
  registerAgentChunkStdout(client, onText);
}
