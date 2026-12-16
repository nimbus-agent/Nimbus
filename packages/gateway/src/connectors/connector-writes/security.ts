// packages/gateway/src/connectors/connector-writes/security.ts
// The four security triage writes (`@nimbus-dev/connectors` 0.25.0, Phase 12 slice 5): the Semgrep
// finding triage, the SonarQube issue transition and hotspot review, and the GitGuardian incident
// status. All `mesh`, all Wave 3: a triage is a status change, undone by setting the status back
// (`security-reversibility.ts`), so none needs a typed confirm. Each action type is the connector's
// own `mutates`, verbatim. Each row reads the finding's current state before the prompt; the
// SonarQube issue row also refuses, before the prompt, a prior state no triage could be undone from.
// An outside agent is never offered these rows (`AGENT_DOOR_NEVER_OFFERED_REASONS`, I58); the model
// door offers them after the owner's enable and a named approval (I53). Spread into the one row
// table by `index.ts`.
import {
  beforeReplyJson,
  boolAt,
  nonEmptyString,
  positiveIntegerArg,
  presentFields,
  stringAt,
} from "./before-select.ts";
import {
  type BeforeStateField,
  type BeforeStateGuard,
  type ConnectorWriteRow,
  row,
  textField,
  withBefore,
  withPreview,
} from "./types.ts";

/** What a capture holds for a vendor field that is null or absent (a capture is a non-empty string). */
export const CAPTURE_NONE = "none";

const orNone = (v: string | undefined): string => (v === undefined || v === "" ? CAPTURE_NONE : v);

// ---- Semgrep -----------------------------------------------------------------------------------

/** `semgrep_get` input: the finding id (a positive integer), and `issue_type` only when given. */
export function semgrepReadArgs(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const findingId = positiveIntegerArg(input["findingId"]);
  if (findingId === undefined) return undefined;
  const issueType = nonEmptyString(input["issue_type"]);
  return issueType === undefined ? { findingId } : { findingId, issue_type: issueType };
}

/** The finding's `triage_state` and `triage_reason`, each {@link CAPTURE_NONE} when absent. */
export function semgrepTriageCaptures(reply: unknown): Record<string, string> {
  const j = beforeReplyJson(reply);
  return {
    triage_state: orNone(stringAt(j, ["triage_state"])),
    triage_reason: orNone(stringAt(j, ["triage_reason"])),
  };
}

function selectSemgrep(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return presentFields([
    ["Status", stringAt(j, ["status"])],
    ["Triage state", stringAt(j, ["triage_state"])],
    ["Triage reason", stringAt(j, ["triage_reason"])],
  ]);
}

// ---- SonarQube issue ---------------------------------------------------------------------------

/** The issue's `issueStatus`, `status` and `resolution`, each {@link CAPTURE_NONE} when absent. */
export function sonarIssueCaptures(reply: unknown): Record<string, string> {
  const j = beforeReplyJson(reply);
  return {
    issueStatus: orNone(stringAt(j, ["issueStatus"])),
    status: orNone(stringAt(j, ["status"])),
    resolution: orNone(stringAt(j, ["resolution"])),
  };
}

export type SonarIssueTransition = "reopen" | "accept" | "falsepositive";

/**
 * The transition that puts an issue back in its captured state, or `undefined` when no transition
 * can (an issue already fixed or closed, or a state that could not be read). From `issueStatus`
 * when there is one (SonarQube 10.4 and later); else from the older `status` and `resolution`.
 */
export function sonarIssueInverseTransition(
  captured: Readonly<Record<string, string>>,
): SonarIssueTransition | undefined {
  const issueStatus = captured["issueStatus"];
  if (issueStatus !== undefined && issueStatus !== CAPTURE_NONE) {
    if (issueStatus === "OPEN" || issueStatus === "CONFIRMED") return "reopen";
    if (issueStatus === "ACCEPTED") return "accept";
    return issueStatus === "FALSE_POSITIVE" ? "falsepositive" : undefined;
  }
  const status = captured["status"];
  if (status === "OPEN" || status === "CONFIRMED" || status === "REOPENED") return "reopen";
  if (status !== "RESOLVED") return undefined;
  const resolution = captured["resolution"];
  if (resolution === "WONTFIX") return "accept";
  return resolution === "FALSE-POSITIVE" ? "falsepositive" : undefined;
}

/** Refuses a transition from a state no transition could restore (an ALLOWLIST of prior states). */
const SONAR_ISSUE_GUARD: BeforeStateGuard = {
  reason:
    "the SonarQube issue is already fixed or closed, or its state could not be read, so a triage could not be undone",
  appliesTo: () => true,
  allows: (reply) => sonarIssueInverseTransition(sonarIssueCaptures(reply)) !== undefined,
};

function selectSonarIssue(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return presentFields([
    ["Issue status", stringAt(j, ["issueStatus"])],
    ["Status", stringAt(j, ["status"])],
    ["Resolution", stringAt(j, ["resolution"])],
    ["Type", stringAt(j, ["type"])],
  ]);
}

// ---- SonarQube hotspot -------------------------------------------------------------------------

/** The hotspot's `status` and `resolution`, each {@link CAPTURE_NONE} when absent. */
export function sonarHotspotCaptures(reply: unknown): Record<string, string> {
  const j = beforeReplyJson(reply);
  return {
    status: orNone(stringAt(j, ["status"])),
    resolution: orNone(stringAt(j, ["resolution"])),
  };
}

function selectSonarHotspot(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  return presentFields([
    ["Status", stringAt(j, ["status"])],
    ["Resolution", stringAt(j, ["resolution"])],
    ["Probability", stringAt(j, ["rule", "vulnerabilityProbability"])],
  ]);
}

/** A key read: one non-empty string input under `key`; else no read. */
function keyArgs(key: string) {
  return (input: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined => {
    const value = nonEmptyString(input[key]);
    return value === undefined ? undefined : { [key]: value };
  };
}

// ---- GitGuardian -------------------------------------------------------------------------------

/** `gitguardian_get` input: the incident id, a positive integer; else no read. */
export function gitguardianReadArgs(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  const id = positiveIntegerArg(input["id"]);
  return id === undefined ? undefined : { id };
}

/** `status`, `secret_revoked` (`true`/`false`) and `ignore_reason`, each {@link CAPTURE_NONE} when absent. */
export function gitguardianCaptures(reply: unknown): Record<string, string> {
  const j = beforeReplyJson(reply);
  const revoked = boolAt(j, ["secret_revoked"]);
  return {
    status: orNone(stringAt(j, ["status"])),
    secret_revoked: revoked === undefined ? CAPTURE_NONE : String(revoked),
    ignore_reason: orNone(stringAt(j, ["ignore_reason"])),
  };
}

function selectGitguardian(reply: unknown): readonly BeforeStateField[] {
  const j = beforeReplyJson(reply);
  const revoked = boolAt(j, ["secret_revoked"]);
  return presentFields([
    ["Status", stringAt(j, ["status"])],
    ["Secret revoked", revoked === undefined ? undefined : String(revoked)],
    ["Ignore reason", stringAt(j, ["ignore_reason"])],
    ["Severity", stringAt(j, ["severity"])],
  ]);
}

// ---- The rows ----------------------------------------------------------------------------------

export const SECURITY_ROWS: readonly ConnectorWriteRow[] = [
  withBefore(
    withPreview(row("semgrep_finding_triage", "semgrep.finding.triage", "mesh", 3), {
      target: "Semgrep finding {findingId}",
      summary: "Triage Semgrep finding {findingId}: set its triage state to {state}",
      fields: [
        textField("findingId", "Finding id"),
        textField("issue_type", "Issue type", "sast"),
        textField("state", "New triage state"),
        textField("reason", "Reason (only with ignored)"),
        textField("note", "Note (posted to Semgrep as written)"),
      ],
    }),
    {
      tool: "semgrep_get",
      argKeys: ["findingId", "issue_type"],
      args: semgrepReadArgs,
      select: selectSemgrep,
    },
  ),
  withBefore(
    withPreview(row("sonarqube_issue_transition", "sonarqube.issue.transition", "mesh", 3), {
      target: "SonarQube issue {issueKey}",
      summary: "Transition SonarQube issue {issueKey}: {transition}",
      fields: [
        textField("issueKey", "Issue key"),
        textField("transition", "Transition (accept, falsepositive or reopen)"),
        textField("comment", "Comment (posted to SonarQube as written)"),
      ],
    }),
    {
      tool: "sonarqube_get",
      argKeys: ["issueKey"],
      args: keyArgs("issueKey"),
      guard: SONAR_ISSUE_GUARD,
      select: selectSonarIssue,
    },
  ),
  withBefore(
    withPreview(row("sonarqube_hotspot_review", "sonarqube.hotspot.change_status", "mesh", 3), {
      target: "SonarQube security hotspot {hotspotKey}",
      summary: "Set SonarQube security hotspot {hotspotKey} to {status}",
      fields: [
        textField("hotspotKey", "Hotspot key"),
        textField("status", "New status"),
        textField("resolution", "Resolution (only with REVIEWED)"),
        textField("comment", "Comment (posted to SonarQube as written)"),
      ],
    }),
    {
      tool: "sonarqube_hotspot_get",
      argKeys: ["hotspotKey"],
      args: keyArgs("hotspotKey"),
      select: selectSonarHotspot,
    },
  ),
  withBefore(
    withPreview(
      row("gitguardian_incident_set_status", "gitguardian.incident.set_status", "mesh", 3),
      {
        target: "GitGuardian incident {id}",
        summary: "Set GitGuardian secret incident {id} to {status}",
        fields: [
          textField("id", "Incident id"),
          textField("status", "New status"),
          textField("secret_revoked", "Secret revoked (only with RESOLVED)"),
          textField("ignore_reason", "Ignore reason (only with IGNORED)"),
          textField("note", "Note (posted to GitGuardian as written)"),
        ],
      },
    ),
    {
      tool: "gitguardian_get",
      argKeys: ["id"],
      args: gitguardianReadArgs,
      select: selectGitguardian,
    },
  ),
];

// ---- Which row triages which indexed item (T5) -------------------------------------------------

/** The part of an indexed item a triage target reads: its external id and its metadata. */
export interface SecurityTriageItem {
  readonly externalId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/** The identifying tool input for an item, or why the item cannot be triaged. */
export type SecurityTriageInput =
  | { readonly ok: true; readonly input: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string };

/**
 * One triageable `(service, item type)`: the row's action type, whether a given item of the type is
 * triageable at all, and the tool input that names it. The verb's own keys (state, transition,
 * status, reason, note) are added by the caller; `input` names the finding only.
 */
export interface SecurityTriageTarget {
  readonly service: "semgrep" | "sonarqube" | "gitguardian";
  readonly itemType: string;
  readonly actionType: string;
  /** `undefined` when the item is triageable, else the fixed reason it is not. */
  notTriageable(item: SecurityTriageItem): string | undefined;
  targetInput(item: SecurityTriageItem): SecurityTriageInput;
}

const ok = (input: Record<string, unknown>): SecurityTriageInput => ({ ok: true, input });
const refuse = (reason: string): SecurityTriageInput => ({ ok: false, reason });

/** A non-empty external id as the key the tool takes. */
function keyInput(key: string, missing: string) {
  return (item: SecurityTriageItem): SecurityTriageInput =>
    item.externalId === "" ? refuse(missing) : ok({ [key]: item.externalId });
}

/** The Semgrep finding id (`metadata.finding_id`) and issue type (`metadata.issue_type`). */
// lane-census: scope=finding service=semgrep
function semgrepTargetInput(item: SecurityTriageItem): SecurityTriageInput {
  const findingId = positiveIntegerArg(item.metadata["finding_id"]);
  if (findingId === undefined) {
    return refuse(
      "this Semgrep finding carries no finding id: re-sync this Semgrep deployment first",
    );
  }
  const issueType = item.metadata["issue_type"];
  return ok(
    issueType === "sast" || issueType === "sca"
      ? { findingId, issue_type: issueType }
      : { findingId },
  );
}

/** The GitGuardian incident id: the item's external id, a positive integer. */
function gitguardianTargetInput(item: SecurityTriageItem): SecurityTriageInput {
  const id = /^\d+$/.test(item.externalId) ? positiveIntegerArg(item.externalId) : undefined;
  return id === undefined ? refuse("this GitGuardian incident has no usable id") : ok({ id });
}

const triageable = (): string | undefined => undefined;

/** Keyed `<service>:<item type>`, the index's `item.type` per service. */
// lane-census: scope=code_issue service=sonarqube
export const SECURITY_TRIAGE_TARGETS: Readonly<Record<string, SecurityTriageTarget>> =
  Object.freeze({
    "semgrep:finding": {
      service: "semgrep",
      itemType: "finding",
      actionType: "semgrep.finding.triage",
      notTriageable: triageable,
      targetInput: semgrepTargetInput,
    },
    "sonarqube:code_issue": {
      service: "sonarqube",
      itemType: "code_issue",
      actionType: "sonarqube.issue.transition",
      notTriageable: (item) =>
        item.metadata["type"] === "VULNERABILITY"
          ? undefined
          : "only a SonarQube VULNERABILITY issue is a security finding to triage",
      targetInput: keyInput("issueKey", "this SonarQube issue has no key"),
    },
    "sonarqube:security_hotspot": {
      service: "sonarqube",
      itemType: "security_hotspot",
      actionType: "sonarqube.hotspot.change_status",
      notTriageable: triageable,
      targetInput: keyInput("hotspotKey", "this SonarQube hotspot has no key"),
    },
    "gitguardian:secret_incident": {
      service: "gitguardian",
      itemType: "secret_incident",
      actionType: "gitguardian.incident.set_status",
      notTriageable: triageable,
      targetInput: gitguardianTargetInput,
    },
  });

/** The triage target of `<service>:<item type>`, own keys only; `undefined` when not triageable. */
export function securityTriageTarget(
  service: string,
  itemType: string,
): SecurityTriageTarget | undefined {
  const key = `${service}:${itemType}`;
  return Object.hasOwn(SECURITY_TRIAGE_TARGETS, key) ? SECURITY_TRIAGE_TARGETS[key] : undefined;
}
