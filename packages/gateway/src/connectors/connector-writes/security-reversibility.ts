// packages/gateway/src/connectors/connector-writes/security-reversibility.ts
// The reversibility of the four security triage writes (connectors 0.25.0, Phase 12 slice 5), used
// by the ONE table in `reversibility.ts`. Every row is undone through its own tool, from the state its
// before reader captured (`security.ts`), under the normalized-status ruling: the inverse restores the
// status (and the reason or resolution that goes with it), never a vendor's history. A call that changed
// nothing, or whose needed capture is `none`, has no inverse (`invert` returns `undefined`; it never guesses).
import { beforeReplyJson, positiveIntegerArg, requiredStringAt } from "./before-select.ts";
import {
  CAPTURE_NONE,
  gitguardianCaptures,
  semgrepTriageCaptures,
  sonarHotspotCaptures,
  sonarIssueCaptures,
  sonarIssueInverseTransition,
} from "./security.ts";
import type { BeforeCaptures, ReversibilityDecl } from "./types.ts";

type ReversibilityEntry = { readonly decl: ReversibilityDecl; readonly captures?: BeforeCaptures };

const asText = (v: unknown): string | undefined =>
  typeof v === "string" && v !== "" ? v : undefined;

/** A captured value, or `undefined` for the sentinel or an absent key. */
const captured = (c: Readonly<Record<string, string>>, key: string): string | undefined => {
  const v = c[key];
  return v === undefined || v === CAPTURE_NONE ? undefined : v;
};

// ---- Semgrep -----------------------------------------------------------------------------------

const SEMGREP_CAPTURES: BeforeCaptures = {
  keys: ["triage_state", "triage_reason"],
  pick: (reply) => semgrepTriageCaptures(reply),
};

/** The 0.25.0 tool's `reason` enum: a captured reason outside it has no inverse the tool accepts. */
export const SEMGREP_REASONS: ReadonlySet<string> = new Set([
  "acceptable_risk",
  "false_positive",
  "no_time",
  "no_triage_reason",
  "duplicate",
]);

/** The triage state the inverse sets: the prior one, or `reopened` for a state no call can set. */
const SEMGREP_INVERSE_STATE: Readonly<Record<string, string>> = Object.freeze({
  ignored: "ignored",
  reviewing: "reviewing",
  fixing: "fixing",
  untriaged: "reopened",
  reopened: "reopened",
  provisionally_ignored: "reopened",
});

function semgrepDecl(): ReversibilityDecl {
  return {
    class: "reversible",
    inverse: "semgrep_finding_triage",
    fromBefore: ["triage_state", "triage_reason"],
    invert: (input, before) => {
      const findingId = positiveIntegerArg(input["findingId"]);
      const prior = captured(before, "triage_state");
      const state =
        prior !== undefined && Object.hasOwn(SEMGREP_INVERSE_STATE, prior)
          ? SEMGREP_INVERSE_STATE[prior]
          : undefined;
      if (state === undefined || findingId === undefined) return undefined;
      const reason = state === "ignored" ? captured(before, "triage_reason") : undefined;
      if (reason !== undefined && !SEMGREP_REASONS.has(reason)) return undefined;
      // Nothing changed: the call set the state (and reason) the inverse would set back.
      if (state === input["state"] && reason === asText(input["reason"])) return undefined;
      const issueType = asText(input["issue_type"]);
      return {
        findingId,
        ...(issueType === undefined ? {} : { issue_type: issueType }),
        state,
        ...(reason === undefined ? {} : { reason }),
      };
    },
  };
}

// ---- SonarQube issue ---------------------------------------------------------------------------

const SONAR_ISSUE_CAPTURES: BeforeCaptures = {
  keys: ["issueStatus", "status", "resolution"],
  pick: (reply) => sonarIssueCaptures(reply),
};

function sonarIssueDecl(): ReversibilityDecl {
  return {
    class: "reversible",
    inverse: "sonarqube_issue_transition",
    fromBefore: ["issueStatus", "status", "resolution"],
    invert: (input, before) => {
      const issueKey = asText(input["issueKey"]);
      const transition = sonarIssueInverseTransition(before);
      if (
        issueKey === undefined ||
        transition === undefined ||
        transition === input["transition"]
      ) {
        return undefined;
      }
      return { issueKey, transition };
    },
  };
}

// ---- SonarQube hotspot -------------------------------------------------------------------------

const SONAR_HOTSPOT_CAPTURES: BeforeCaptures = {
  keys: ["status", "resolution"],
  pick: (reply) => sonarHotspotCaptures(reply),
};

const HOTSPOT_RESOLUTIONS: ReadonlySet<string> = new Set(["FIXED", "SAFE", "ACKNOWLEDGED"]);

function sonarHotspotDecl(): ReversibilityDecl {
  return {
    class: "reversible",
    inverse: "sonarqube_hotspot_review",
    fromBefore: ["status", "resolution"],
    invert: (input, before) => {
      const hotspotKey = asText(input["hotspotKey"]);
      const status = captured(before, "status");
      if (hotspotKey === undefined) return undefined;
      if (status === "TO_REVIEW") {
        return input["status"] === "TO_REVIEW" ? undefined : { hotspotKey, status };
      }
      const resolution = captured(before, "resolution");
      if (
        status !== "REVIEWED" ||
        resolution === undefined ||
        !HOTSPOT_RESOLUTIONS.has(resolution)
      ) {
        return undefined;
      }
      if (input["status"] === "REVIEWED" && input["resolution"] === resolution) return undefined;
      return { hotspotKey, status, resolution };
    },
  };
}

// ---- GitGuardian -------------------------------------------------------------------------------

const GITGUARDIAN_CAPTURES: BeforeCaptures = {
  keys: ["status", "secret_revoked", "ignore_reason"],
  pick: (reply) => gitguardianCaptures(reply),
};

/** The 0.25.0 tool's `ignore_reason` enum: a captured reason outside it has no inverse. */
export const GITGUARDIAN_IGNORE_REASONS: ReadonlySet<string> = new Set([
  "test_credential",
  "false_positive",
  "low_risk",
  "invalid",
]);

const isOpen = (s: unknown): boolean => s === "TRIGGERED" || s === "ASSIGNED";

/** The inverse's status and its one extra field, or `undefined` when the capture cannot supply it. */
function gitguardianRestore(
  before: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const status = captured(before, "status");
  if (isOpen(status)) return { status: "TRIGGERED" };
  if (status === "RESOLVED") {
    const revoked = captured(before, "secret_revoked");
    if (revoked !== "true" && revoked !== "false") return undefined;
    return { status, secret_revoked: revoked === "true" };
  }
  if (status === "IGNORED") {
    const reason = captured(before, "ignore_reason");
    return reason === undefined || !GITGUARDIAN_IGNORE_REASONS.has(reason)
      ? undefined
      : { status, ignore_reason: reason };
  }
  return undefined;
}

function gitguardianDecl(): ReversibilityDecl {
  return {
    class: "reversible",
    inverse: "gitguardian_incident_set_status",
    fromBefore: ["status", "secret_revoked", "ignore_reason"],
    invert: (input, before) => {
      const id = input["id"];
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return undefined;
      const restore = gitguardianRestore(before);
      if (restore === undefined) return undefined;
      // Nothing changed: an open incident reopened, or the same resolve or ignore again.
      const same =
        (isOpen(restore["status"]) && isOpen(input["status"])) ||
        (restore["status"] === input["status"] &&
          restore["secret_revoked"] === input["secret_revoked"] &&
          restore["ignore_reason"] === input["ignore_reason"]);
      return same ? undefined : { id, ...restore };
    },
  };
}

const lasting = (reason: string): ReversibilityEntry => ({
  decl: { class: "irreversible", reason },
});
const OKTA_CAPTURES: BeforeCaptures = {
  keys: ["status"],
  pick: (reply) => ({ status: requiredStringAt(beforeReplyJson(reply), ["status"]) }),
};
const FIREHYDRANT_OVER = lasting("a FireHydrant incident cannot be reopened through Nimbus");

/** The entries of the one reversibility table for the security triage and incident rows, by tool id. */
export const SECURITY_REVERSIBILITY: Readonly<Record<string, ReversibilityEntry>> = Object.freeze({
  semgrep_finding_triage: { captures: SEMGREP_CAPTURES, decl: semgrepDecl() },
  sonarqube_issue_transition: { captures: SONAR_ISSUE_CAPTURES, decl: sonarIssueDecl() },
  sonarqube_hotspot_review: { captures: SONAR_HOTSPOT_CAPTURES, decl: sonarHotspotDecl() },
  gitguardian_incident_set_status: { captures: GITGUARDIAN_CAPTURES, decl: gitguardianDecl() },
  okta_user_suspend: {
    captures: OKTA_CAPTURES,
    decl: {
      class: "reversible",
      inverse: "okta_user_unsuspend",
      fromBefore: ["status"],
      invert: ({ userId, login }, before) =>
        before["status"] === "ACTIVE" ? { userId, login } : undefined,
    },
  },
  okta_user_unsuspend: lasting("a sign-in made after a suspension is lifted cannot be undone"),
  firehydrant_incident_resolve: FIREHYDRANT_OVER,
  firehydrant_incident_close: FIREHYDRANT_OVER,
});
