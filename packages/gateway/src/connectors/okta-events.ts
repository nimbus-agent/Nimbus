/** Which System Log events are read, and what is kept of one (I72). Pure. */
import type { IdentityEvent } from "../identity-events/types.ts";
import { asRecord, nonEmptyStringField } from "./unknown-record.ts";

/** Read whatever their outcome. */
export const OKTA_EVENT_TYPES = [
  "security.threat.detected",
  "security.breached_credential.detected",
  "user.risk.detect",
  "user.account.lock",
  "user.account.report_suspicious_activity_by_enduser",
  "user.mfa.factor.deactivate",
  "user.mfa.factor.reset_all",
  "user.mfa.okta_verify.deny_push",
  "user.account.privilege.grant",
  "user.account.privilege.revoke",
  "group.privilege.grant",
  "system.api_token.create",
  "system.api_token.revoke",
  "policy.lifecycle.update",
  "policy.lifecycle.deactivate",
  "user.lifecycle.suspend",
  "user.lifecycle.unsuspend",
] as const;

/** Read only when they failed: the successful ones are every sign-in of everyone. */
export const OKTA_FAILURE_EVENT_TYPES = [
  "user.session.start",
  "user.authentication.auth_via_mfa",
] as const;

const ANY: ReadonlySet<string> = new Set(OKTA_EVENT_TYPES);
const FAILED: ReadonlySet<string> = new Set(OKTA_FAILURE_EVENT_TYPES);
const MAX_TEXT = 512;
const MAX_TARGETS = 20;

/** The one filter that is ever sent. */
export const OKTA_LOG_FILTER = [
  ...OKTA_EVENT_TYPES.map((t) => `eventType eq "${t}"`),
  ...OKTA_FAILURE_EVENT_TYPES.map((t) => `(eventType eq "${t}" and outcome.result eq "FAILURE")`),
].join(" or ");

const text = (from: Record<string, unknown> | undefined, key: string): string | null =>
  from === undefined ? null : (nonEmptyStringField(from, key)?.slice(0, MAX_TEXT) ?? null);

function wanted(eventType: string, result: string | null): boolean {
  return ANY.has(eventType) || (FAILED.has(eventType) && result === "FAILURE");
}

/** `null`: not an event of the filter, or one without an id or a time. */
export function mapOktaEvent(raw: unknown): IdentityEvent | null {
  const e = asRecord(raw);
  const uuid = text(e, "uuid");
  const eventType = text(e, "eventType");
  const published = Date.parse(text(e, "published") ?? "");
  const outcome = asRecord(e?.["outcome"]);
  const result = text(outcome, "result");
  if (e === undefined || uuid === null || eventType === null || Number.isNaN(published))
    return null;
  if (!wanted(eventType, result)) return null;

  const actor = asRecord(e["actor"]);
  const client = asRecord(e["client"]);
  const security = asRecord(e["securityContext"]);
  const debug = asRecord(asRecord(e["debugContext"])?.["debugData"]);
  const proxy = security?.["isProxy"];
  const targets = (Array.isArray(e["target"]) ? e["target"] : []).slice(0, MAX_TARGETS);
  const ofTargets = (key: string): string[] => targets.map((t) => text(asRecord(t), key) ?? "");
  return {
    uuid,
    published,
    eventType,
    result,
    reason: text(outcome, "reason"),
    severity: text(e, "severity"),
    actorId: text(actor, "id"),
    actorType: text(actor, "type"),
    actorLogin: text(actor, "alternateId"),
    ip: text(client, "ipAddress"),
    country: text(asRecord(client?.["geographicalContext"]), "country"),
    asOrg: text(security, "asOrg"),
    isProxy: typeof proxy === "boolean" ? proxy : null,
    threatSuspected: debug?.["threatSuspected"] === "true",
    targetIds: ofTargets("id"),
    targetTypes: ofTargets("type"),
  };
}
