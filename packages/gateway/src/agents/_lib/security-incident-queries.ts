// Builds the security incident brief (Phase 12 Wave 3, I73) from the local index and the stored Okta events. A pure
// read: nothing is looked up elsewhere, and the commands it names are text.

import type { Database } from "bun:sqlite";
import { isIP } from "node:net";
import type { GapNote } from "@nimbus-dev/sdk";

import { firehydrantIsBehind } from "../../connectors/firehydrant-sync.ts";
import { oktaLogIsBehind } from "../../connectors/okta-sync.ts";
import { wizOpenIssuesTruncated } from "../../connectors/wiz-sync.ts";
import { identityEventsBetween } from "../../identity-events/store.ts";
import { IDENTITY_EVENT_KEEP_MS, type IdentityEvent } from "../../identity-events/types.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import type { RecordRow } from "../../incident/incident-store.ts";
import { getOwnerRecordOf } from "../../incident/owner-records.ts";
import { isThreatService } from "../../incident/threat-sources.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { type AwsSecuritySetting, awsCoverage, awsRemedy } from "./aws-security-coverage.ts";
import { GUARDDUTY } from "./guardduty-coverage.ts";
import { connectorState } from "./posture-sources.ts";
import { hardenedPlain } from "./render.ts";
import {
  canonicalIp,
  emailsIn,
  IndicatorTally,
  indicatorsIn,
  withoutLiveLinks,
} from "./security-incident-indicators.ts";
import {
  type AffectedServices,
  affectedServices,
  type DeclaredService,
  deployCheckOf,
  exposedEndpoints,
  riskyDeploys,
} from "./security-incident-services.ts";
import {
  INCIDENT_LIST_SHOWN,
  type IncidentSubject,
  type Listed,
  listed,
  type SecurityIncidentBrief,
  type SecurityIncidentSource,
  type SignInEventRow,
} from "./security-incident-types.ts";

const DAY_MS = 86_400_000;
export const DEFAULT_SINCE_MS = DAY_MS;
const MAX_WINDOW_MS = 90 * DAY_MS;
const ACCOUNTS_IN_COMMANDS = 10;
const UNMATCHED_SHOWN = 20;

export interface SecurityIncidentBuildContext {
  readonly db: Database;
  readonly subject: IncidentSubject;
  /** The subject itself, when it is an Okta event. */
  readonly event: IdentityEvent | null;
  readonly sinceMs: number;
  readonly views: readonly ServiceView[];
  /** The declared services; `null` when the declarations cannot be read. */
  readonly declared: readonly DeclaredService[] | null;
  readonly projectRepos: Readonly<Record<string, string>>;
  /** Why `projectRepos` could not be read, when it could not. */
  readonly projectReposError?: string;
  readonly guardduty: AwsSecuritySetting;
  /** The owner's runbooks that match a record. */
  readonly runbooksFor: (record: IncidentRecordV1) => {
    readonly names: readonly string[];
    readonly refusedFiles: number;
  };
  readonly now: number;
}

// The links are taken last: `hardenedPlain` drops backticks and invisible characters, and a scheme
// written around one (`ht`tps://`) is whole again only after it.
const plain = (s: string, max = 256): string => withoutLiveLinks(hardenedPlain(s, max));
const plainOrNull = (s: string | null): string | null => (s === null ? null : plain(s));

function windowOf(subject: IncidentSubject, sinceMs: number, now: number) {
  const last = Math.min(subject.endedAt ?? now, subject.startedAt + MAX_WINDOW_MS);
  return { from: subject.startedAt - sinceMs, to: Math.max(last, subject.startedAt) };
}

/** The event's address, when what Okta sent as one is one. */
const addressOf = ({ ip }: IdentityEvent): string | null =>
  ip !== null && isIP(ip) !== 0 ? canonicalIp(ip) : null;

/** Okta writes this as the id of an actor it does not know: it is nobody's account. */
const NO_ACCOUNT = "unknown";

/** The people of an event: who did it, and to whom. An application or a system actor is shared by everybody. */
function accountsOf(event: IdentityEvent | null): Set<string> {
  if (event === null) return new Set();
  const { actorId, actorType, targetIds, targetTypes } = event;
  const people = targetIds.filter((_, i) => targetTypes[i] === "User");
  if (actorId !== null && actorType === "User") people.push(actorId);
  return new Set(people.filter((id) => id !== NO_ACCOUNT));
}

/** Whether an event shares an address or an account with the incident. */
function relatedTo(
  subject: IncidentSubject,
  own: IdentityEvent | null,
): (event: IdentityEvent) => boolean {
  const ips = new Set(
    indicatorsIn(subject.text).flatMap((i) => (i.kind === "ip" ? [i.value] : [])),
  );
  const ownIp = own === null ? null : addressOf(own);
  if (ownIp !== null) ips.add(ownIp);
  const accounts = accountsOf(own);
  const logins = emailsIn(subject.text);
  return (e) => {
    const ip = addressOf(e);
    return (
      e.uuid === own?.uuid ||
      (ip !== null && ips.has(ip)) ||
      (e.actorId !== null && accounts.has(e.actorId)) ||
      e.targetIds.some((id) => accounts.has(id)) ||
      (e.actorLogin !== null && logins.has(e.actorLogin.toLowerCase()))
    );
  };
}

function eventRow(e: IdentityEvent, own: IdentityEvent | null): SignInEventRow {
  const from = [e.country, e.asOrg].filter((v) => v !== null).join(", ");
  return {
    at: e.published,
    type: plain(e.eventType),
    result: plainOrNull(e.result),
    reason: plainOrNull(e.reason),
    account: plainOrNull(e.actorLogin),
    ip: addressOf(e),
    from: from === "" ? null : plain(from),
    proxy: e.isProxy === true,
    threatSuspected: e.threatSuspected,
    own: e.uuid === own?.uuid,
  };
}

/** The rows around the incident: the oldest alone could leave out its own event and all that came after. */
function eventsAround(
  events: readonly IdentityEvent[],
  startedAt: number,
  own: IdentityEvent | null,
): Listed<SignInEventRow> {
  const found = events.findIndex((e) =>
    own === null ? e.published >= startedAt : e.uuid === own.uuid,
  );
  const middle = found === -1 ? events.length : found;
  const first = Math.max(
    0,
    Math.min(middle - INCIDENT_LIST_SHOWN / 2, events.length - INCIDENT_LIST_SHOWN),
  );
  const rows = events.slice(first, first + INCIDENT_LIST_SHOWN).map((e) => eventRow(e, own));
  return { rows, shown: rows.length, total: events.length };
}

function tallyOf(subject: IncidentSubject, events: readonly IdentityEvent[]) {
  const tally = new IndicatorTally();
  for (const i of indicatorsIn(subject.text)) tally.add(i, subject.source);
  for (const event of events) {
    const ip = addressOf(event);
    if (ip !== null) tally.add({ kind: "ip", value: ip }, "okta");
  }
  return tally.split();
}

/** Only what a shell reads as one plain word goes into a command: the texts come from whoever tried to sign in. */
const isPlainWord = (s: string): boolean => /^[A-Za-z0-9][\w.@+-]{0,255}$/.test(s);
/** The rule `nimbus incident runbook --runbook` has for a name. */
const RUNBOOK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The record's own command, then one for each runbook whose name the command takes. */
function recordCommands(record: RecordRow | null, runbooks: readonly string[]): string[] {
  if (record === null) return [];
  return [
    `nimbus incident show ${record.id}`,
    ...runbooks
      .filter((name) => RUNBOOK_NAME.test(name))
      .map((name) => `nimbus incident runbook ${record.id} --runbook ${name}`),
  ];
}

/** A FireHydrant incident is resolved, then closed; a closed one has no next step. */
function firehydrantCommands(subject: IncidentSubject): string[] {
  if (subject.source !== "firehydrant" || !isPlainWord(subject.providerId)) return [];
  const { metadata } = subject;
  // lane-census: scope=response_incident service=firehydrant
  const isClosed = typeof metadata["closed_at"] === "number";
  // lane-census: scope=response_incident service=firehydrant
  const next = typeof metadata["resolved_at"] === "number" ? "close" : "resolve";
  return isClosed ? [] : [`nimbus security respond ${next} ${subject.providerId}`];
}

function suspendCommands(
  own: IdentityEvent | null,
  events: readonly IdentityEvent[],
): { commands: string[]; accountsNotNamed: number } {
  const accounts = new Map<string, string>();
  // The incident's own account first, so that it is never among those left out.
  for (const { actorType, actorId, actorLogin } of own === null ? events : [own, ...events]) {
    if (actorType !== "User" || actorId === null || actorLogin === null) continue;
    if (actorId === NO_ACCOUNT) continue;
    if (isPlainWord(actorId) && isPlainWord(actorLogin)) accounts.set(actorId, actorLogin);
  }
  return {
    commands: [...accounts]
      .slice(0, ACCOUNTS_IN_COMMANDS)
      .map(([id, login]) => `nimbus security respond suspend ${id} --login ${login}`),
    accountsNotNamed: Math.max(0, accounts.size - ACCOUNTS_IN_COMMANDS),
  };
}

function commandsOf(
  subject: IncidentSubject,
  own: IdentityEvent | null,
  events: readonly IdentityEvent[],
  record: RecordRow | null,
  runbooks: readonly string[],
): { commands: string[]; accountsNotNamed: number } {
  const suspensions = suspendCommands(own, events);
  return {
    commands: [
      ...recordCommands(record, runbooks),
      ...firehydrantCommands(subject),
      ...suspensions.commands,
    ],
    accountsNotNamed: suspensions.accountsNotNamed,
  };
}

const CUT: Readonly<
  Partial<
    Record<SecurityIncidentSource, (cursor: string | null, now: number) => boolean | undefined>
  >
> = {
  okta: oktaLogIsBehind,
  firehydrant: firehydrantIsBehind,
  wiz: (cursor) => wizOpenIssuesTruncated(cursor),
};

type IncidentCoverage = Pick<SecurityIncidentBrief["coverage"], "sources" | "guarddutyNotRead">;

function coverageOf({
  db,
  subject,
  guardduty: setting,
  now,
}: SecurityIncidentBuildContext): IncidentCoverage {
  const { notRead, ...guardduty } = awsCoverage(db, GUARDDUTY, setting, now);
  const needed: SecurityIncidentSource[] = [...new Set([subject.source, "okta", "wiz"] as const)];
  const sources = needed.map((source) => {
    if (source === "guardduty") return { source, ...guardduty, cut: false };
    const row = db.query("SELECT cursor FROM scheduler_state WHERE service_id = ?").get(source) as {
      cursor: string | null;
    } | null;
    const known = connectorState(db, source);
    const read = CUT[source];
    const cut = read === undefined ? false : read(row?.cursor ?? null, now);
    // A source that is not in order says so itself.
    return { source, ...known, cut: cut ?? (known.state === "ok" ? ("unknown" as const) : false) };
  });
  return { sources, guarddutyNotRead: subject.source === "guardduty" ? notRead : [] };
}

function gapsOf(
  ctx: SecurityIncidentBuildContext,
  sources: SecurityIncidentBrief["coverage"]["sources"],
  services: AffectedServices,
): GapNote[] {
  const gaps: GapNote[] = sources
    .filter((s) => ["not_connected", "off", "misconfigured", "unauthenticated"].includes(s.state))
    .map(({ source }) => ({
      category: "missing_connector",
      detail: `\`${source}\` cannot be read for this incident.`,
      remediation:
        source === "guardduty"
          ? awsRemedy(ctx.db, GUARDDUTY, ctx.guardduty)
          : `nimbus connector auth ${source}`,
    }));
  if (ctx.declared === null) {
    gaps.push({
      category: "missing_relation_emit",
      detail: "The `[ci.service.*]` declarations cannot be read, so services may be missing here.",
      remediation: "`nimbus config explain ci.service` names the bad entry",
    });
  }
  if (ctx.projectReposError !== undefined) {
    gaps.push({
      category: "missing_relation_emit",
      detail: `\`[security.project_repos]\` cannot be read, so findings that need it are missing from the services and deployments here: ${plain(ctx.projectReposError)}`,
      remediation: "`nimbus config explain security` names the file",
    });
  }
  if (services.unmatched.length > 0) {
    gaps.push({
      category: "missing_relation_emit",
      detail: `Of the services or repositories this incident names, ${String(services.unmatched.length)} match no service Nimbus knows.`,
      remediation: "declare the service as `[ci.service.<id>]` in nimbus.toml",
    });
  }
  return gaps;
}

/** A stored record that cannot be parsed is said to have no runbooks, as `incident show` treats it. */
function parsed(record: RecordRow | null): IncidentRecordV1 | null {
  try {
    return record === null ? null : (JSON.parse(record.record_json) as IncidentRecordV1);
  } catch {
    return null;
  }
}

export function buildSecurityIncidentBrief(
  ctx: SecurityIncidentBuildContext,
): SecurityIncidentBrief {
  const { db, subject, event, sinceMs, views, projectRepos, now } = ctx;
  const window = windowOf(subject, sinceMs, now);
  const events = identityEventsBetween(db, window.from, window.to, relatedTo(subject, event));
  const { external, internal } = tallyOf(subject, events);
  const services = affectedServices(db, subject, views, ctx.declared ?? [], projectRepos);
  const record = getOwnerRecordOf(db, subject.ref);
  const recordFacts = parsed(record);
  // A runbook that names no source fits every record, and none can be run for a threat's.
  const runbooks =
    record === null || recordFacts === null || isThreatService(record.trigger_service)
      ? { names: [], refusedFiles: 0 }
      : ctx.runbooksFor(recordFacts);
  const coverage = coverageOf(ctx);
  return {
    kind: "security_incident",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: 0,
    gaps: gapsOf(ctx, coverage.sources, services),
    query: { id: plain(subject.ref), sinceMs },
    incident: {
      source: subject.source,
      ref: plain(subject.ref),
      title: plain(subject.title, 200),
      severity: plainOrNull(subject.severity),
      status: plainOrNull(subject.status),
      startedAt: subject.startedAt,
      startKnown: subject.startKnown,
      endedAt: subject.endedAt,
    },
    window,
    indicators: listed(external),
    internalAddresses: listed(internal),
    signInEvents: eventsAround(events, subject.startedAt, event),
    services: {
      ...listed(services.rows),
      state: services.state,
      unmatched: services.unmatched.slice(0, UNMATCHED_SHOWN),
    },
    exposed: listed(exposedEndpoints(db, services, subject)),
    deploys: listed(riskyDeploys(db, services, views, projectRepos, window)),
    deployCheck: deployCheckOf(db, services, window, now),
    runbooks: {
      ...listed(runbooks.names.map((n) => plain(n))),
      refusedFiles: runbooks.refusedFiles,
    },
    record: record === null ? null : { id: record.id, status: record.status },
    ...commandsOf(subject, event, events, record, runbooks.names),
    coverage: { ...coverage, eventsExpired: window.from < now - IDENTITY_EVENT_KEEP_MS },
  };
}
