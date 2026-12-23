// The `nimbus access unused` brief (Phase 12 Wave 4, I72). Every name from AWS is hardened.
import type { GapNote } from "@nimbus-dev/sdk";

import type { AccessState } from "../../access/types.ts";
import type { AccessReview, AccessRules, PolicyReview } from "../../access/unused.ts";
import type { OktaAccessState } from "../../okta-access/types.ts";
import type { OktaAccessReview, OktaAccessRules, OktaAppReview } from "../../okta-access/unused.ts";
import type { Cut } from "./supply-chain-types.ts";

export type PolicyVerdict = PolicyReview["state"];

export interface OktaAccessBuildInput {
  readonly state: OktaAccessState | undefined;
  readonly syncProblem: string | null;
}

export interface AccessReviewBuildContext {
  /** Whether AWS is part of the answer. */
  readonly aws: boolean;
  /** Null when Okta is not part of it. */
  readonly okta: OktaAccessBuildInput | null;
  /** What the last runs stored, or undefined before the first. */
  readonly state: AccessState | undefined;
  readonly rules: AccessRules & OktaAccessRules;
  /** The Terraform repository of the account, when the owner named one. */
  readonly terraformRepoOf: (account: string) => string | null;
  /** One policy, principal, application or person; undefined for all of them. */
  readonly target: string | undefined;
  /** Why the sync itself is not running, in words, or null. */
  readonly syncProblem: string | null;
  readonly now: number;
}

export interface AccessEntryRow {
  readonly entry: string;
  /** Position of its statement in the policy, from 1. */
  readonly statement: number;
  /** `service`: nothing of the service was used. `action`: the service was, this action was not. */
  readonly rule: "service" | "action";
  readonly lastUsedAt: number | null;
  readonly hasCondition: boolean;
}

export interface AccessPolicyRow {
  readonly name: string;
  readonly key: string;
  readonly kind: "managed" | "inline";
  readonly state: PolicyVerdict;
  readonly holders: Cut<string>;
  readonly findings: Cut<AccessEntryRow>;
  /** Look unused so far; they count from `dueAt` on. */
  readonly early: Cut<AccessEntryRow>;
  readonly dueAt: number | null;
  readonly unknown: number;
}

export interface OktaPersonRow {
  readonly name: string;
  readonly through: "direct" | "group" | "unknown";
  /** Days since 1970 in UTC. */
  readonly lastUsedOn: number | null;
  /** For one that is unused so far: when it counts. */
  readonly dueAt: number | null;
}

export interface OktaAppRow {
  readonly label: string;
  readonly state: OktaAppReview["state"];
  readonly assigned: number;
  readonly unused: Cut<OktaPersonRow>;
  readonly early: Cut<OktaPersonRow>;
  readonly firstDueAt: number | null;
  readonly used: number;
  readonly notJudged: number;
}

export interface OktaAccessPart {
  readonly syncProblem: string | null;
  readonly data: OktaAccessReview["data"];
  /** Since when, and up to when, every sign-in was read. */
  readonly coveredFrom: number | null;
  readonly readTo: number | null;
  /** With a target the applications it names; without one, those with an unused assignment, the most first. */
  readonly apps: Cut<OktaAppRow>;
  /** Applications with a sign-on mode that is not judged. */
  readonly otherApps: number;
  readonly ignoredNothing: Cut<string>;
  readonly totals: {
    readonly apps: number;
    readonly withUnused: number;
    readonly unused: number;
    readonly early: number;
    readonly firstDueAt: number | null;
    readonly notJudged: number;
  };
}

export interface AccessReviewBrief {
  kind: "access_review";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  query: { target: string | null };
  /** Whether AWS is part of the answer; when not, its fields below are empty. */
  aws: boolean;
  okta: OktaAccessPart | null;
  syncProblem: string | null;
  account: string | null;
  unusedDays: number;
  inventory: AccessReview["inventory"];
  inventoryAt: number | null;
  /** While one of these Regions is on, nothing is called unused. */
  untrackedRegions: readonly string[];
  /** The Terraform repository of this account, when the owner named one. */
  terraformRepo: string | null;
  /** With a target every policy it names; without one, those with an unused entry, the riskiest first. */
  policies: Cut<AccessPolicyRow>;
  /** Attached to nobody. */
  unattached: Cut<string>;
  totals: {
    readonly policies: number;
    readonly withFindings: number;
    readonly findings: number;
    readonly early: number;
    /** When the first of the `early` ones counts. */
    readonly firstDueAt: number | null;
    readonly unknown: number;
    readonly states: Readonly<Partial<Record<PolicyVerdict, number>>>;
  };
}
