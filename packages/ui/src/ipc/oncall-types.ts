/** Wire shapes of the pushed on-call briefs. */

export interface PushedBriefSummary {
  readonly incidentId: string;
  readonly status: "ok" | "failed";
  readonly createdAt: number;
  readonly retriedAt: number | null;
  readonly title: string | null;
  readonly service: string | null;
}

export interface PushSinkOutcome {
  readonly outcome: string;
  readonly reason?: string;
  readonly at: number;
}

export interface PushedBriefDetail extends PushedBriefSummary {
  readonly briefMarkdown: string | null;
  readonly failureCode: string | null;
  readonly delivery: Readonly<Record<string, PushSinkOutcome>>;
  /** The proposal the push carried (IC5b), run only by `nimbus oncall pushed <id> --remediate`, never here; absent from an older gateway. */
  readonly proposal?: PushedBriefProposal | null;
}

export interface PushedBriefProposal {
  readonly recordId: string;
  readonly proposalId: string;
  readonly kind: string;
  readonly toolId: string;
  readonly reversibility: "reversible" | "irreversible" | "unknown";
  readonly confidence: number | null;
  readonly expiresAtMs: number;
}

export interface PushedBriefList {
  readonly enabled: boolean;
  readonly identity: "resolved" | "unresolved";
  readonly briefs: readonly PushedBriefSummary[];
  /** Whether pushed briefs can post to ChatOps. Optional: a gateway before this field omits it. */
  readonly chatops?: { readonly namespace: string | null; readonly posting: boolean };
}

export interface PushedBriefGet {
  readonly brief: PushedBriefDetail | null;
}
