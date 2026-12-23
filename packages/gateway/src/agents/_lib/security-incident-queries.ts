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
import { getByTriggerItem, type RecordRow } from "../../incident/incident-store.ts";
import type { ServiceView } from "../../servicecatalog/service-view.ts";
import { connectorState } from "./posture-sources.ts";
import { hardenedPlain } from "./render.ts";
import {
  canonicalIp,
  emailsIn,
  IndicatorTally,
  indicatorsIn,
} from "./security-incident-indicators.ts";
import {
  type AffectedServices,
  affectedServices,
  type DeclaredService,
  exposedEndpoints,
  riskyDeploys,
} from "./security-incident-services.ts";
import {
  type IncidentSubject,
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
  /** The owner's runbooks that match a record. */
  readonly runbooksFor: (record: IncidentRecordV1) => {
    readonly names: readonly string[];
    readonly refusedFiles: number;
  };
  readonly now: number;
}

const plain = (s: string, max = 256): string => hardenedPlain(s, max);
const plainOrNull = (s: string | null): string | null => (s === null ? null : plain(s));

function windowOf(subject: IncidentSubject, sinceMs: number, now: number) {
  const last = Math.min(subject.endedAt ?? now, subject.startedAt + MAX_WINDOW_MS);
  return { from: subject.startedAt - sinceMs, to: Math.max(last, subject.startedAt) };
}

/** The event's address, when what Okta sent as one is one. */
const addressOf = ({ ip }: IdentityEvent): string | null =>
  ip !== null && isIP(ip) !== 0 ? canonicalIp(ip) : null;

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
  const accounts = new Set(own === null ? [] : own.targetIds);
  if (own?.actorId != null) accounts.add(own.actorId);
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

function commandsOf(
  subject: IncidentSubject,
  events: readonly IdentityEvent[],
  record: RecordRow | null,
  runbooks: readonly string[],
): string[] {
  const out: string[] = [];
  if (record !== null) {
    out.push(`nimbus incident show ${record.id}`);
    out.push(
      ...runbooks.filter(isPlainWord).map((name) => `nimbus incident runbook ${record.id} ${name}`),
    );
  }
  if (subject.source === "firehydrant" && isPlainWord(subject.providerId)) {
    const { metadata } = subject;
    // lane-census: scope=response_incident service=firehydrant
    const isClosed = typeof metadata["closed_at"] === "number";
    // lane-census: scope=response_incident service=firehydrant
    const next = typeof metadata["resolved_at"] === "number" ? "close" : "resolve";
    if (!isClosed) {
      out.push(`nimbus security respond ${next} ${subject.providerId}`);
    }
  }
  const accounts = new Map<string, string>();
  for (const { actorType, actorId, actorLogin } of events) {
    if (actorType !== "User" || actorId === null || actorLogin === null) continue;
    if (isPlainWord(actorId) && isPlainWord(actorLogin)) accounts.set(actorId, actorLogin);
  }
  for (const [id, login] of [...accounts].slice(0, ACCOUNTS_IN_COMMANDS)) {
    out.push(`nimbus security respond suspend ${id} --login ${login}`);
  }
  return out;
}

const CUT: Readonly<
  Partial<Record<SecurityIncidentSource, (cursor: string | null, now: number) => boolean>>
> = {
  okta: oktaLogIsBehind,
  firehydrant: firehydrantIsBehind,
  wiz: (cursor) => wizOpenIssuesTruncated(cursor) === true,
};

function sourcesOf(db: Database, subject: IncidentSubject, now: number) {
  const needed: SecurityIncidentSource[] = [...new Set([subject.source, "okta", "wiz"] as const)];
  return needed.map((source) => {
    const row = db.query("SELECT cursor FROM scheduler_state WHERE service_id = ?").get(source) as {
      cursor: string | null;
    } | null;
    const cut = CUT[source]?.(row?.cursor ?? null, now) ?? false;
    return { source, ...connectorState(db, source), cut };
  });
}

function gapsOf(
  ctx: SecurityIncidentBuildContext,
  sources: SecurityIncidentBrief["coverage"]["sources"],
  services: AffectedServices,
): GapNote[] {
  const gaps: GapNote[] = sources
    .filter((s) => s.state === "not_connected" || s.state === "unauthenticated")
    .map(({ source }) => ({
      category: "missing_connector",
      detail: `\`${source}\` cannot be read for this incident.`,
      remediation: `nimbus connector auth ${source}`,
    }));
  if (ctx.declared === null) {
    gaps.push({
      category: "missing_relation_emit",
      detail: "The `[ci.service.*]` declarations cannot be read, so services may be missing here.",
      remediation: "`nimbus config explain ci.service` names the bad entry",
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
  const record = getByTriggerItem(db, subject.ref);
  const recordFacts = parsed(record);
  const runbooks =
    recordFacts === null ? { names: [], refusedFiles: 0 } : ctx.runbooksFor(recordFacts);
  const sources = sourcesOf(db, subject, now);
  return {
    kind: "security_incident",
    agentVersion: 1,
    generatedAt: now,
    latencyMs: 0,
    gaps: gapsOf(ctx, sources, services),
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
    signInEvents: listed(events.map((e) => eventRow(e, event))),
    services: {
      ...listed(services.rows),
      state: services.state,
      unmatched: services.unmatched.slice(0, UNMATCHED_SHOWN),
    },
    exposed: listed(exposedEndpoints(db, services, subject)),
    deploys: listed(riskyDeploys(db, services, views, projectRepos, window)),
    runbooks: {
      ...listed(runbooks.names.map((n) => plain(n))),
      refusedFiles: runbooks.refusedFiles,
    },
    record: record === null ? null : { id: record.id, status: record.status },
    commands: commandsOf(subject, events, record, runbooks.names),
    coverage: { sources, eventsExpired: window.from < now - IDENTITY_EVENT_KEEP_MS },
  };
}
