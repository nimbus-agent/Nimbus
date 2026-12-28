/** Answering a peer's request for a shared namespace: one decision by id, or the listening prompt. */

import { confirm, isCancel } from "@clack/prompts";
import type { ConfirmPrompt, TeamClient, TeamRpcClient } from "./types.ts";

export async function respondToConsent(
  client: TeamRpcClient,
  requestId: string,
  approved: boolean,
): Promise<void> {
  try {
    const r = await client.call<{ matched?: boolean }>("federation.consentRespond", {
      requestId,
      approved,
    });
    if (r.matched === false) {
      process.stderr.write(
        `No pending consent request for ${requestId} (already answered or timed out).\n`,
      );
      process.exitCode = 1;
    } else {
      process.stdout.write(`consent ${approved ? "approved" : "denied"} for ${requestId}\n`);
    }
  } catch (e) {
    process.stderr.write(
      `Error responding to consent request: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    process.exitCode = 1;
  }
}

/**
 * Handles a single `federation.consentRequest` notification: prompt the operator and submit the
 * decision. Extracted from {@link runConsentListener} (which keeps only the notification
 * registration + the run-until-interrupted wait) so the decision logic is unit-testable with an
 * injected `prompt`. The real listener passes clack's `confirm`.
 */
export async function handleConsentNotification(
  client: TeamRpcClient,
  params: unknown,
  prompt: ConfirmPrompt,
  isCancelled: (value: unknown) => boolean,
): Promise<void> {
  // `params` is external (notification payload) — narrow safely before any property access so a
  // null / non-object payload can't throw in this fire-and-forget listener path.
  if (typeof params !== "object" || params === null) return;
  const p = params as {
    requestId?: unknown;
    peerId?: unknown;
    namespace?: unknown;
    purpose?: unknown;
  };
  const requestId = typeof p.requestId === "string" ? p.requestId : undefined;
  if (requestId === undefined) return;
  const peerId = typeof p.peerId === "string" ? p.peerId : "?";
  const namespace = typeof p.namespace === "string" ? p.namespace : "?";
  const purpose = typeof p.purpose === "string" ? p.purpose : "?";
  const ok = await prompt({
    message: `Peer ${peerId} requests namespace "${namespace}" (purpose: ${purpose}). Approve?`,
  });
  if (isCancelled(ok)) {
    // Esc/cancel: do NOT submit a deny — leave the query to time out on the answerer.
    process.stdout.write(`consent prompt cancelled for ${requestId}; leaving it to time out.\n`);
    return;
  }
  try {
    await client.call("federation.consentRespond", {
      requestId,
      approved: ok === true,
    });
  } catch (e) {
    process.stderr.write(
      `Error sending consent decision: ${e instanceof Error ? e.message : String(e)}\n`,
    );
  }
}

/**
 * Prints the banner and registers the `federation.consentRequest` handler, binding the real clack
 * `confirm` + `isCancel` (the single untestable shell call site). Extracted from {@link
 * runConsentListener} so the registration + dispatch-to-handler is unit-testable; the handler stays
 * DI-only so all its branches are coverable.
 */
export function registerConsentListener(client: TeamClient): void {
  process.stdout.write("Listening for federation consent requests. Press Ctrl-C to stop.\n");
  client.onNotification("federation.consentRequest", (params: unknown) => {
    void handleConsentNotification(client, params, confirm, isCancel);
  });
}

export async function runConsentListener(client: TeamClient): Promise<void> {
  registerConsentListener(client);
  await new Promise<void>(() => {}); // run until interrupted (Ctrl-C)
}
