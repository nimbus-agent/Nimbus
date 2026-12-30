import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { transitionHealth } from "../../connectors/health.ts";
import { identityEventStore } from "../../identity-events/store.ts";
import type { IdentityEvent } from "../../identity-events/types.ts";
import type { IncidentRecordV1 } from "../../incident/incident-record-types.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { runSecurityIncident } from "../security-incident.ts";
import { incident as recordFor } from "./__fixtures__/deps-seed.ts";
import { synced, wiz } from "./__fixtures__/posture-seed.ts";
import { DAY, freshDb, NOW, snyk, view } from "./__fixtures__/security-seed.ts";
import { contractViolations } from "./brief-contract.ts";
import { renderSecurityIncident } from "./render.ts";
import type { SecurityIncidentBuildContext } from "./security-incident-queries.ts";
import { resolveSecurityIncident } from "./security-incident-ref.ts";
import type { SecurityIncidentBrief } from "./security-incident-types.ts";

const HOUR = 3_600_000;
const PAY = view("pay", ["github:acme/pay"], {
  owners: [{ value: "team-a", source: "nimbus.toml" }] as never,
});

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => {
  db.close();
});

let events = 0;
const event = (over: Partial<IdentityEvent> = {}): IdentityEvent => {
  events += 1;
  return {
    uuid: `ev-${String(events)}`,
    published: NOW - HOUR,
    eventType: "user.session.start",
    result: "FAILURE",
    reason: "INVALID_CREDENTIALS",
    severity: "WARN",
    actorId: "00u1",
    actorType: "User",
    actorLogin: "dana@acme.example",
    ip: "8.8.4.4",
    country: "Norway",
    asOrg: "isp",
    isProxy: false,
    threatSuspected: false,
    targetIds: [],
    targetTypes: [],
    ...over,
  };
};
const okta = (...list: IdentityEvent[]): void => {
  identityEventStore(db, new AbortController().signal).save(list);
};

function item(
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown>,
  over: { title?: string; body?: string } = {},
): string {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: over.title ?? `${service} ${externalId}`,
    ...(over.body === undefined ? {} : { bodyPreview: over.body }),
    modifiedAt: NOW - HOUR,
    syncedAt: NOW,
    metadata,
  });
  return `${service}:${externalId}`;
}
const hydrant = (id: string, over: Record<string, unknown> = {}, body?: string): string =>
  item(
    "firehydrant",
    "response_incident",
    id,
    {
      number: 42,
      started_at: NOW - 2 * HOUR,
      severity: "SEV1",
      milestone: "started",
      services: ["Pay", "Ghost"],
      ...over,
    },
    body === undefined ? {} : { body },
  );

function refused(id: string): string {
  const r = resolveSecurityIncident(db, id);
  return r.ok ? "resolved" : r.message;
}

type Over = Partial<SecurityIncidentBuildContext>;
function brief(id: string, over: Over = {}): SecurityIncidentBrief {
  const r = resolveSecurityIncident(db, id);
  if (!r.ok) throw new Error(r.message);
  return runSecurityIncident({
    db,
    subject: r.subject,
    event: r.event,
    sinceMs: DAY,
    views: [PAY],
    declared: [{ id: "pay", pagerdutyServices: ["PSVC"] }],
    projectRepos: {},
    guardduty: { kind: "off" },
    runbooksFor: () => ({ names: [], refusedFiles: 0 }),
    now: NOW,
    ...over,
  });
}

/** The text of one section of the rendered brief. */
function section(b: SecurityIncidentBrief, heading: string): string {
  const text = renderSecurityIncident(b);
  expect(contractViolations(b, text)).toEqual([]);
  const at = text.indexOf(`## ${heading}\n`);
  if (at < 0) throw new Error(`no section ${heading}`);
  const next = text.indexOf("\n## ", at + 1);
  return text.slice(at, next < 0 ? undefined : next);
}

function deploy(id: string, startedAt: number, service = "pay"): void {
  item("github_actions", "deployment", id, {});
  db.run(
    `INSERT INTO deployment_items (id, provider, nimbus_service_id, environment, sha, ref, started_at_ms, conclusion, created_at)
     VALUES (?, 'github-actions', ?, 'prod', 'abcdef0123456789', 'main', ?, 'success', 1)`,
    [`github_actions:${id}`, service, startedAt],
  );
}

describe("what an id names", () => {
  test("an item id, the provider's id, a FireHydrant number, a record id and an Okta event", () => {
    const id = hydrant("fh-1");
    for (const wanted of [id, "fh-1", "#42"]) {
      expect(resolveSecurityIncident(db, wanted)).toMatchObject({ ok: true, subject: { ref: id } });
    }
    item("pagerduty", "incident", "1", { opened_at_ms: NOW - HOUR });
    recordFor(db, "pay", NOW - HOUR);
    const row = db.query("SELECT id, trigger_item_id AS item FROM incident_record").get() as {
      id: string;
      item: string;
    };
    db.run("UPDATE incident_record SET trigger_item_id = 'pagerduty:1'");
    expect(brief(row.id).incident.ref).toBe("pagerduty:1");
    const e = event({ uuid: "ev-named" });
    okta(e);
    for (const wanted of ["ev-named", "okta:ev-named"]) {
      expect(brief(wanted).incident).toMatchObject({ source: "okta", ref: "okta:ev-named" });
    }
  });

  test("an unknown id, two of one name, and what the brief does not take are refused", () => {
    expect(refused("nope")).toStartWith("no incident 'nope' is in the index");
    item("pagerduty", "incident", "same", {});
    item("jira", "alert", "same", {});
    expect(refused("same")).toBe("'same' names more than one: jira:same, pagerduty:same");
    const pr = item("github", "pr", "7", {});
    expect(refused(pr)).toContain("is not a security incident this brief takes");
    wiz(db, "tc");
    expect(refused("wiz:tc")).toContain("not a threat detection");
    expect(refused("tc")).toContain("not a threat detection");
    expect(refused("bad`\u001b[31m")).toStartWith("no incident 'bad\\[31m' is");
  });

  test("a source without a start time says that the last change stands in", () => {
    const id = item("jira", "alert", "A1", { priority: "P1" });
    const b = brief(id);
    expect(b.incident).toMatchObject({ startKnown: false, startedAt: NOW - HOUR, severity: "P1" });
    const text = renderSecurityIncident(b);
    expect(text.slice(0, text.indexOf("## Summary"))).toContain("gives no start time");
  });

  test("each source's own times are read, dates written out included", () => {
    const at = new Date(NOW - 3 * HOUR).toISOString();
    const gg = item("gitguardian", "secret_incident", "5", { date: at, ignored_at: at });
    expect(brief(gg).incident).toMatchObject({
      startedAt: NOW - 3 * HOUR,
      endedAt: NOW - 3 * HOUR,
    });
    wiz(db, "t", { type: "THREAT_DETECTION", created_at: at, resolved_at: "not a date" });
    expect(brief("wiz:t").incident).toMatchObject({ startedAt: NOW - 3 * HOUR, endedAt: null });
  });
});

describe("indicators and sign-in events", () => {
  test("events that share an address or an account are listed in order; others are not", () => {
    const id = hydrant("fh-1", {}, "Logins from 8.8.4.4 as Eve@Acme.example, host 10.0.0.9");
    okta(
      event({ published: NOW - HOUR, eventType: "second" }),
      event({
        published: NOW - 2 * HOUR,
        eventType: "first",
        actorLogin: "eve@acme.example",
        ip: "1.1.1.1",
      }),
      event({ eventType: "other", actorId: "00u9", actorLogin: "x@acme.example", ip: "9.9.9.9" }),
      event({ eventType: "too-early", published: NOW - 3 * DAY }),
    );
    const b = brief(id);
    expect(b.signInEvents.rows.map((e) => e.type)).toEqual(["first", "second"]);
    const text = section(b, "Related sign-in events");
    expect(text).toContain("`8[.]8[.]4[.]4`");
    expect(text).toContain("dana@acme.example");
    const seen = section(b, "Indicators");
    expect(seen).toContain("not a verdict");
    expect(seen).toContain("- `8[.]8[.]4[.]4`: address, seen 2 times in FireHydrant, Okta");
    expect(seen).toContain("Internal or reserved addresses:\n\n- `10[.]0[.]0[.]9`");
  });

  test("an Okta event brings in what its account and its targets did", () => {
    okta(
      event({
        uuid: "me",
        targetIds: ["00u2", "0oa-app"],
        targetTypes: ["User", "AppInstance"],
        ip: null,
      }),
      event({ eventType: "by-target", actorId: "00u2", ip: null }),
      event({ eventType: "on-target", actorId: "admin", targetIds: ["00u1"], ip: "7.7.7.7" }),
      event({ eventType: "unrelated", actorId: "00u9", targetIds: ["0oa-app"], ip: null }),
    );
    const b = brief("me");
    expect(b.signInEvents.rows.map((e) => e.type).sort()).toEqual([
      "by-target",
      "on-target",
      "user.session.start",
    ]);
    expect(section(b, "Related sign-in events")).toContain("this incident");
    expect(section(b, "Affected services")).toContain("An Okta event names no service.");
    expect(section(b, "Exposed endpoints")).toContain("does not mean nothing was found");
  });

  test("an actor Okta does not know, or one that is no person, ties nothing to the incident", () => {
    for (const over of [{ actorId: "unknown" }, { actorId: "sys", actorType: "SystemPrincipal" }]) {
      const mine = event({ ...over, ip: null });
      okta(mine, event({ ...over, ip: null }));
      const b = brief(mine.uuid);
      expect(b.signInEvents.total).toBe(1);
      expect(b.commands).toEqual([]);
    }
  });

  test("a value that Okta calls an address and is none is not shown as one", () => {
    okta(event({ uuid: "me", ip: "`rm -rf`", isProxy: true, threatSuspected: true }));
    const b = brief("me");
    expect(b.indicators.total).toBe(0);
    expect(b.signInEvents.rows[0]?.ip).toBeNull();
    const text = section(b, "Related sign-in events");
    expect(text).toContain("through a proxy · Okta suspects a threat");
    expect(renderSecurityIncident(b)).not.toContain("rm -rf");
  });

  test("the list is cut at 50 and says how many more there are", () => {
    okta(...Array.from({ length: 60 }, () => event()));
    const b = brief(hydrant("fh-1", {}, "8.8.4.4"));
    expect(b.signInEvents).toMatchObject({ shown: 50, total: 60 });
    expect(section(b, "Related sign-in events")).toContain("- and 10 more");
  });

  test("a cut list keeps the incident's own event, and what came after it", () => {
    const at = (n: number) => NOW - HOUR + n * 1000;
    okta(
      ...Array.from({ length: 80 }, (_, n) => event({ uuid: `s${String(n)}`, published: at(n) })),
    );
    const shownOf = (id: string) => brief(id).signInEvents.rows.map((r) => r.at);
    expect(shownOf("s60")).toEqual(Array.from({ length: 50 }, (_, n) => at(n + 30)));
    expect(shownOf("s40")[25]).toBe(at(40));
    expect(shownOf("s0")[0]).toBe(at(0));
    const fh = hydrant("fh-1", { started_at: at(40) }, "8.8.4.4");
    expect(shownOf(fh)[25]).toBe(at(40));
    const before = hydrant("fh-2", { started_at: at(500), resolved_at: at(501) }, "8.8.4.4");
    expect(shownOf(before)[49]).toBe(at(79));
  });

  test("a link in a text from the index is not a live one", () => {
    const title = "See https://evil.example/x";
    const b = brief(item("pagerduty", "incident", "1", {}, { title }));
    expect(b.incident.title).toBe("See hxxps://evil.example/x");
  });

  test("a link whose scheme is split by a character the brief drops is not a live one either", () => {
    const split = [
      "ht`tps://evil.example/a",
      "ht\u200Btp://evil.example/b",
      "h\u202Ettps://evil.example/c",
    ];
    for (const [n, title] of split.entries()) {
      const b = brief(item("pagerduty", "incident", `s${n}`, {}, { title }));
      expect(b.incident.title).toStartWith("hxxp");
      expect(b.incident.title).not.toMatch(/https?:\/\//i);
    }
    wiz(db, "t", { type: "THREAT_DETECTION", resource_service: "pay" });
    wiz(db, "open", {
      severity: "CRITICAL",
      resource_service: "pay",
      title: "ht`tps://evil.example/d",
    });
    expect(brief("wiz:t").exposed.rows.map((r) => r.title)).toEqual(["hxxps://evil.example/d"]);
  });

  test("without a whole read of Okta, no event is not `none`", () => {
    const id = hydrant("fh-1");
    expect(section(brief(id), "Related sign-in events")).toContain("could not be read whole");
    synced(db, "okta");
    expect(section(brief(id), "Related sign-in events")).toContain("None from 2026-11-29");
  });
});

describe("services, exposure and deploys", () => {
  test("FireHydrant's names, whatever their case; one that is not known is listed", () => {
    const text = section(brief(hydrant("fh-1")), "Affected services");
    expect(text).toContain("- pay: owned by team-a");
    expect(text).toContain("- Ghost: matches no service Nimbus knows");
  });

  test("PagerDuty by the declared id, Jira by its record, a finding by its repository", () => {
    const pd = item("pagerduty", "incident", "1", { pagerduty_service_id: "PSVC" });
    expect(brief(pd).services.rows.map((s) => s.id)).toEqual(["pay"]);
    const none = brief(pd, { declared: null });
    expect(none.services.state).toBe("none_matched");
    expect(none.gaps.map((g) => g.detail).join()).toContain("declarations cannot be read");
    expect(brief(item("pagerduty", "incident", "2", {})).services.state).toBe("none_named");

    const jira = item("jira", "alert", "J1", {});
    expect(section(brief(jira), "Affected services")).toContain("The incident names no service.");
    recordFor(db, "pay", NOW - HOUR);
    db.run("UPDATE incident_record SET trigger_item_id = ?", [jira]);
    expect(brief(jira).services.rows.map((s) => s.id)).toEqual(["pay"]);

    wiz(db, "t", { type: "THREAT_DETECTION", resource_service: "PAY", project_ids: ["p1"] });
    expect(brief("wiz:t").services.rows.map((s) => s.id)).toEqual(["pay"]);
  });

  test("Wiz's open issues on the services are listed, the incident's own and closed ones are not", () => {
    wiz(db, "t", { type: "THREAT_DETECTION", resource_service: "pay" });
    wiz(db, "worst", { severity: "CRITICAL", resource_service: "Pay", title: "Open door" });
    wiz(db, "closed", { status: "RESOLVED", resource_service: "pay" });
    wiz(db, "elsewhere", { resource_service: "web" });
    wiz(db, "config", { type: "CLOUD_CONFIGURATION", resource_service: "pay" });
    const b = brief("wiz:t");
    expect(b.exposed.rows.map((r) => r.id)).toEqual(["wiz:worst"]);
    const text = section(b, "Exposed endpoints");
    expect(text).toContain("**critical** Open door");
    expect(text).toContain("Nimbus scanned no network");
  });

  test("recent deploys are listed only while the service has an open critical or high finding", () => {
    const id = hydrant("fh-1");
    expect(section(brief(id), "Recent deploys with open vulnerabilities")).toContain(
      "That does not mean there was none",
    );
    deploy("d1", NOW - 5 * HOUR);
    deploy("d2", NOW - 3 * HOUR);
    deploy("old", NOW - 9 * DAY);
    const heading = "Recent deploys with open vulnerabilities";
    expect(section(brief(id), heading)).toContain(
      "2 deployments indexed in the window, with no open critical or high finding",
    );
    expect(section(brief(id), heading)).toContain("No scanner could be read");
    synced(db, "snyk");
    expect(section(brief(id), heading)).toContain("Findings are from Snyk.");
    transitionHealth(db, "snyk", { type: "persistent_error", error: "x" });
    expect(section(brief(id), heading)).toContain("Not in order: Snyk.");
    snyk(db, { id: "1", severity: "Critical" });
    const b = brief(id);
    expect(b.deploys.rows.map((d) => d.startedAt)).toEqual([NOW - 3 * HOUR, NOW - 5 * HOUR]);
    expect(section(b, heading)).toContain(
      "pay to prod, `abcdef012345`, success: 1 critical, 0 high",
    );
  });
});

describe("the record, the runbooks and the commands", () => {
  test("nothing is invented for an incident without a record", () => {
    const b = brief(hydrant("fh-1"));
    expect(section(b, "Operational record")).toContain("None.");
    expect(section(b, "Runbooks")).toContain("this incident has none");
  });

  test("a record brings its runbooks and their commands", () => {
    const id = item("pagerduty", "incident", "1", { opened_at_ms: NOW - HOUR });
    recordFor(db, "pay", NOW - HOUR);
    db.run("UPDATE incident_record SET trigger_item_id = ?", [id]);
    const asked: IncidentRecordV1[] = [];
    const runbooksFor = (r: IncidentRecordV1) => {
      asked.push(r);
      return { names: ["restart", "odd name"], refusedFiles: 1 };
    };
    const b = brief(id, { runbooksFor });
    expect(asked).toHaveLength(1);
    const text = section(b, "Runbooks");
    expect(text).toContain("- restart\n- odd name\n1 runbook file could not be read");
    const record = b.record?.id ?? "";
    expect(b.commands).toEqual([
      `nimbus incident show ${record}`,
      `nimbus incident runbook ${record} --runbook restart`,
    ]);
    expect(section(brief(id), "Runbooks")).toContain("None of your runbooks matches");
    db.run("UPDATE incident_record SET record_json = '{'");
    expect(brief(id, { runbooksFor }).runbooks.total).toBe(0);
    expect(asked).toHaveLength(1);
  });

  test("resolve, then close, then nothing; suspensions only for people", () => {
    const text = "8.8.4.4";
    okta(event(), event({ actorId: "app1", actorType: "PublicClientApp" }));
    const suspend = "nimbus security respond suspend 00u1 --login dana@acme.example";
    const of = (over: Record<string, unknown>) => brief(hydrant("fh-1", over, text)).commands;
    expect(of({})).toEqual(["nimbus security respond resolve fh-1", suspend]);
    expect(of({ resolved_at: NOW - HOUR })).toEqual([
      "nimbus security respond close fh-1",
      suspend,
    ]);
    expect(of({ resolved_at: NOW - HOUR, closed_at: NOW - HOUR })).toEqual([suspend]);
    expect(section(brief("fh-1"), "Commands")).toContain("Nothing here has been run");
  });

  test("the incident's own account comes first, and accounts left out are counted", () => {
    const at = (n: number) => NOW - HOUR + n;
    okta(
      ...Array.from({ length: 12 }, (_, n) =>
        event({ actorId: `u${String(n)}`, actorLogin: `u${String(n)}`, published: at(n) }),
      ),
      event({ uuid: "me", published: at(20) }),
    );
    const b = brief("me");
    expect(b.commands).toHaveLength(10);
    expect(b.commands[0]).toContain("suspend 00u1 ");
    expect(section(b, "Commands")).toContain("- 3 more accounts in the related sign-in events");
  });

  test.each(["dana@acme.example; rm -rf ~", "$(id)", "--json", "a b", "a\nb", "`id`"])(
    "a login a shell would read otherwise goes into no command: %j",
    (actorLogin) => {
      okta(event({ actorLogin }));
      const b = brief(hydrant("fh-1", { closed_at: NOW }, "8.8.4.4"));
      expect(b.signInEvents.total).toBe(1);
      expect(section(b, "Commands")).toContain("None.");
    },
  );
});

describe("what the brief could not see is said above the summary", () => {
  const head = (b: SecurityIncidentBrief): string => {
    const text = renderSecurityIncident(b);
    return text.slice(0, text.indexOf("## Summary"));
  };

  test("sources that are off, failing or behind", () => {
    const id = hydrant("fh-1");
    expect(head(brief(id))).toContain("Okta");
    expect(brief(id).gaps.map((g) => g.remediation)).toContain("nimbus connector auth okta");
    for (const s of ["firehydrant", "okta", "wiz"]) synced(db, s);
    expect(head(brief(id))).toBe("# Security incident · firehydrant fh-1\n\n");
    synced(db, "wiz", true);
    expect(head(brief(id))).toContain("The last read of Wiz stopped with more to read");
    db.run("UPDATE scheduler_state SET cursor = NULL WHERE service_id = 'wiz'");
    expect(head(brief(id))).toContain("cannot tell whether the last read of Wiz was whole");
    transitionHealth(db, "okta", { type: "persistent_error", error: "x" });
    expect(head(brief(id))).toContain("or older, or absent");
  });

  test("a window that starts before events are kept", () => {
    const old = hydrant("fh-1", { started_at: NOW - 100 * DAY, resolved_at: NOW - 99 * DAY });
    const b = brief(old);
    expect(b.window).toEqual({ from: NOW - 101 * DAY, to: NOW - 99 * DAY });
    expect(head(b)).toContain("no longer kept");
  });
});
