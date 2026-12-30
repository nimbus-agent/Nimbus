// `nimbus incident security <id>`. No model rewords it (I73 (f)). `## Summary` names no account and no address; the
// other sections are reserved (I31).

import {
  INCIDENT_SOURCE_LABELS,
  securityIncidentDisclosures,
} from "../security-incident-disclosures.ts";
import { defanged } from "../security-incident-indicators.ts";
import type {
  IndicatorRow,
  Listed,
  SecurityIncidentBrief,
  SecurityIncidentSource,
  SignInEventRow,
} from "../security-incident-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { isoDay, plural, renderGaps, renderLatency, reserved } from "./_shared.ts";

export const SECURITY_INCIDENT_HEADINGS = {
  indicators: "## Indicators",
  events: "## Related sign-in events",
  services: "## Affected services",
  exposed: "## Exposed endpoints",
  deploys: "## Recent deploys with open vulnerabilities",
  runbooks: "## Runbooks",
  record: "## Operational record",
  commands: "## Commands",
  coverage: "## Coverage",
} as const;

const utc = (at: number): string =>
  `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const count = (n: number, one: string): string => `${String(n)} ${plural(n, one)}`;

/** The rows, then how many are not shown. */
function lines<T>(list: Listed<T>, line: (row: T) => string): string[] {
  const more = list.total - list.shown;
  return [...list.rows.map(line), ...(more > 0 ? [`- and ${String(more)} more`] : [])];
}

const canRead = (b: SecurityIncidentBrief, source: SecurityIncidentSource): boolean =>
  b.coverage.sources.some((s) => s.source === source && s.state === "ok" && !s.cut);

/** What an empty list means: "none" is said only of a source that could be read. */
const nothing = (b: SecurityIncidentBrief, source: SecurityIncidentSource, none: string): string =>
  canRead(b, source)
    ? none
    : `None found, but ${INCIDENT_SOURCE_LABELS[source]} could not be read whole.`;

const KIND_LABELS = { ip: "address", url: "URL", sha256: "SHA-256" } as const;

const indicatorLine = (r: IndicatorRow): string => {
  const seen = r.seenIn.map((s) => INCIDENT_SOURCE_LABELS[s]).join(", ");
  return `- \`${defanged(r)}\`: ${KIND_LABELS[r.kind]}, seen ${count(r.count, "time")} in ${seen}`;
};

function indicators(b: SecurityIncidentBrief): string[] {
  if (b.indicators.total + b.internalAddresses.total === 0) {
    return ["No address, link or SHA-256 hash is in the incident or in a related sign-in event."];
  }
  return [
    "Seen in connection with this incident. This is not a verdict that any of them is hostile.",
    "",
    ...lines(b.indicators, indicatorLine),
    ...(b.internalAddresses.total === 0
      ? []
      : ["", "Internal or reserved addresses:", "", ...lines(b.internalAddresses, indicatorLine)]),
  ];
}

function eventLine(e: SignInEventRow): string {
  const facts = [
    e.account ?? "account not named",
    e.ip === null ? null : `\`${defanged({ kind: "ip", value: e.ip })}\``,
    e.from,
    e.result,
    e.reason,
    e.proxy ? "through a proxy" : null,
    e.threatSuspected ? "Okta suspects a threat" : null,
    e.own ? "this incident" : null,
  ].filter((f) => f !== null);
  return `- ${utc(e.at)} **${e.type}** ${facts.join(" · ")}`;
}

function events(b: SecurityIncidentBrief): string[] {
  const span = `${utc(b.window.from)} to ${utc(b.window.to)}`;
  if (b.signInEvents.total === 0) {
    const none = `None from ${span} shares an address or an account with the incident.`;
    return [nothing(b, "okta", none)];
  }
  return [
    `From ${span}, sharing an address or an account with the incident:`,
    "",
    ...lines(b.signInEvents, eventLine),
  ];
}

/** Why there is no service, for the sections that need one. */
function noService(b: SecurityIncidentBrief): string {
  const { state } = b.services;
  if (state === "source_has_none") return "An Okta event names no service.";
  return state === "none_named"
    ? "The incident names no service."
    : "None of the services it names is known to Nimbus.";
}

function services(b: SecurityIncidentBrief): string[] {
  const { state, unmatched } = b.services;
  return [
    ...(state === "known" ? [] : [noService(b)]),
    ...lines(b.services, (s) => {
      const owners = s.owners.length === 0 ? "no owner known" : `owned by ${s.owners.join(", ")}`;
      return `- ${s.id}: ${owners}`;
    }),
    ...(state === "known" || unmatched.length === 0 ? [] : [""]),
    ...unmatched.map((name) => `- ${name}: matches no service Nimbus knows`),
  ];
}

const emptyBecause = (b: SecurityIncidentBrief): string =>
  `Not looked at. ${noService(b)} That does not mean nothing was found.`;

function exposed(b: SecurityIncidentBrief): string[] {
  if (b.services.state !== "known") return [emptyBecause(b)];
  if (b.exposed.total === 0) {
    return [nothing(b, "wiz", "Wiz reports none on resources tagged with these services.")];
  }
  return [
    "What Wiz reports on resources tagged with these services. Nimbus scanned no network.",
    "",
    ...lines(
      b.exposed,
      (r) => `- **${r.severity}** ${r.title} — ${r.resource} · ${r.service} · ${r.kind} · ${r.id}`,
    ),
  ];
}

/** Which scanners the answer rests on. */
function scanners({ deployCheck: { read, unread } }: SecurityIncidentBrief): string {
  const from =
    read.length === 0
      ? "No scanner could be read, so this does not say there are none."
      : `Findings are from ${read.join(", ")}.`;
  return unread.length === 0 ? from : `${from} Not in order: ${unread.join(", ")}.`;
}

function deploys(b: SecurityIncidentBrief): string[] {
  if (b.services.state !== "known") return [emptyBecause(b)];
  if (b.deployCheck.deployments === 0) {
    return [
      "No deployment of these services in the window is indexed. That does not mean there was none.",
    ];
  }
  if (b.deploys.total === 0) {
    return [
      `${count(b.deployCheck.deployments, "deployment")} indexed in the window, with no open critical or high finding indexed for the services' repositories. ${scanners(b)}`,
    ];
  }
  return [
    "The findings are those open in the service's repositories now; they need not come from the deployment. " +
      scanners(b),
    "",
    ...lines(
      b.deploys,
      (d) =>
        `- ${utc(d.startedAt)} ${d.service} to ${d.environment}, \`${d.sha}\`, ${d.conclusion}: ${String(d.critical)} critical, ${String(d.high)} high open`,
    ),
  ];
}

function runbooks(b: SecurityIncidentBrief): string[] {
  const refused = b.runbooks.refusedFiles;
  const note =
    refused === 0
      ? []
      : [
          `${count(refused, "runbook file")} could not be read; \`nimbus incident runbook <id>\` names each.`,
        ];
  if (b.record === null) {
    return [
      "None: runbooks are matched to an operational incident record, and this incident has none.",
    ];
  }
  if (b.incident.source === "guardduty") {
    return ["None: runbooks are for outages, and this is the record of a security threat."];
  }
  if (b.runbooks.total === 0) return ["None of your runbooks matches this incident.", ...note];
  return [...lines(b.runbooks, (name) => `- ${name}`), ...note];
}

const record = (b: SecurityIncidentBrief): string[] =>
  b.record === null
    ? ["None. Nimbus keeps one for a PagerDuty incident or a Jira Service Management alert."]
    : [`- ${b.record.id} (${b.record.status})`];

const commands = (b: SecurityIncidentBrief): string[] =>
  b.commands.length === 0
    ? ["None."]
    : [
        "For you to run if you decide to. Nothing here has been run, and being named here is not a verdict on an account.",
        "",
        ...b.commands.map((c) => `- \`${c}\``),
        ...(b.accountsNotNamed === 0
          ? []
          : [
              `- ${count(b.accountsNotNamed, "more account")} in the related sign-in events, not named here`,
            ]),
      ];

function coverage(b: SecurityIncidentBrief): string[] {
  return [
    ...b.coverage.sources.map((s) => {
      const when = s.lastSyncMs === null ? "never synced" : `last synced ${isoDay(s.lastSyncMs)}`;
      const facts = s.state === "ok" ? [when] : [s.state.replaceAll("_", " "), when];
      return `- ${INCIDENT_SOURCE_LABELS[s.source]}: ${facts.join(", ")}`;
    }),
    "- Okta: only its security events, for 90 days; the first sync reads 7 days back.",
    "- An address is the client's as Okta saw it. No reputation service was asked.",
  ];
}

export function securityIncidentReservedBlocks(
  b: SecurityIncidentBrief,
): readonly { heading: string; markdown: string }[] {
  const h = SECURITY_INCIDENT_HEADINGS;
  const parts: readonly [string, string[]][] = [
    [h.indicators, indicators(b)],
    [h.events, events(b)],
    [h.services, services(b)],
    [h.exposed, exposed(b)],
    [h.deploys, deploys(b)],
    [h.runbooks, runbooks(b)],
    [h.record, record(b)],
    [h.commands, commands(b)],
    [h.coverage, coverage(b)],
  ];
  return parts.map(([heading, body]) => ({
    heading,
    markdown: [heading, "", ...body].join("\n"),
  }));
}

function summary(b: SecurityIncidentBrief): string {
  const { source, severity, status, startedAt, endedAt } = b.incident;
  const about = [severity, status].filter((v) => v !== null).join(", ");
  const kind = source === "okta" ? "Okta event" : `${INCIDENT_SOURCE_LABELS[source]} incident`;
  const ended = endedAt === null ? ", with no end recorded" : `, ended ${utc(endedAt)}`;
  const end = source === "okta" ? "" : ended;
  const aside = about === "" ? "" : ` (${about})`;
  const found = [
    count(b.indicators.total, "indicator"),
    count(b.signInEvents.total, "related sign-in event"),
    count(b.services.total, "affected service"),
    count(b.exposed.total, "exposed endpoint"),
    `${count(b.deploys.total, "recent deploy")} with open vulnerabilities`,
  ];
  return [
    "## Summary",
    "",
    `${kind}${aside}, started ${utc(startedAt)}${end}. Found: ${found.join(", ")}.`,
  ].join("\n");
}

export function renderSecurityIncident(brief: SecurityIncidentBrief, opts?: RenderOpts): string {
  return [
    `# Security incident · ${brief.incident.title}`,
    ...securityIncidentDisclosures(brief).map((d) => d.line),
    summary(brief),
    ...securityIncidentReservedBlocks(brief).map((blk) => reserved(blk.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts).trim(),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
