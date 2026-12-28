/** The owner, the policy and the refusal reader the `connector.allowAgentWrites` tests share. */

import type { AnswerSource } from "../../engine/types.ts";
import type { ConsentCoordinator } from "../consent.ts";

export class FakeConsent implements ConsentCoordinator {
  prompts: string[] = [];
  requests = 0;
  approved = true;
  source: AnswerSource = "human";
  onRequest: (() => void) | undefined;
  requestConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    this.onRequest?.();
    return Promise.resolve({ approved: this.approved, answerSource: this.source });
  }
  requestConfirmedConsent(_c: string, p: { prompt: string }) {
    this.requests++;
    this.prompts.push(p.prompt);
    return Promise.resolve({ approved: this.approved, typed: "", answerSource: this.source });
  }
  rejectAllPending(): void {}
  pendingCount(): number {
    return 0;
  }
}

export type Policy = { capabilitiesDisabled: ReadonlySet<string> };
export const OPEN: Policy = { capabilitiesDisabled: new Set<string>() };

export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}
