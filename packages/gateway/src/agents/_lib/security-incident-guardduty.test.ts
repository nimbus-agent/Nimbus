import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  ACCESS_KEY,
  accessKeyResource,
  findingId,
  remote,
} from "../../connectors/guardduty/testing/findings.ts";
import { identityEventStore } from "../../identity-events/store.ts";
import type { IdentityEvent } from "../../identity-events/types.ts";
import { assembleThreat } from "../../incident/threat-record.ts";
import { runSecurityIncident } from "../security-incident.ts";
import { guarddutySynced, ON, readAt, threat } from "./__fixtures__/guardduty-seed.ts";
import { synced } from "./__fixtures__/posture-seed.ts";
import { DAY, freshDb, NOW, UNESCAPED_LINK, view } from "./__fixtures__/security-seed.ts";
import type { AwsSecuritySetting } from "./aws-security-coverage.ts";
import { contractViolations } from "./brief-contract.ts";
import { renderSecurityIncident } from "./render.ts";
import { resolveSecurityIncident } from "./security-incident-ref.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => db.close());

function signIn(over: Partial<IdentityEvent>): void {
  const event: IdentityEvent = {
    uuid: "ev-1",
    published: Date.parse("2026-12-30T05:30:00Z"),
    eventType: "user.session.start",
    result: "SUCCESS",
    reason: null,
    severity: "INFO",
    actorId: "00u1",
    actorType: "User",
    actorLogin: "dana@example.com",
    ip: "8.8.4.4",
    country: null,
    asOrg: null,
    isProxy: false,
    threatSuspected: false,
    targetIds: [],
    targetTypes: [],
    ...over,
  };
  identityEventStore(db, new AbortController().signal).save([event]);
}

function brief(
  id: string,
  setting: AwsSecuritySetting = ON,
  now = NOW,
  runbooksFor = () => ({ names: [] as string[], refusedFiles: 0 }),
) {
  const r = resolveSecurityIncident(db, id);
  if (!r.ok) throw new Error(r.message);
  const b = runSecurityIncident({
    db,
    subject: r.subject,
    event: r.event,
    sinceMs: DAY,
    views: [view("payments", ["github:acme/pay"])],
    declared: [],
    projectRepos: {},
    guardduty: setting,
    runbooksFor,
    now,
  });
  const text = renderSecurityIncident(b);
  expect(contractViolations(b, text)).toEqual([]);
  return { b, text, source: b.coverage.sources.find((s) => s.source === "guardduty") };
}

describe("a GuardDuty threat as the incident", () => {
  test("by its item id or GuardDuty's own, with severity, state, start and the tag's service", () => {
    const id = threat(db, { severity: 9 });
    for (const wanted of [id, findingId(1)]) {
      const { b, text } = brief(wanted);
      expect(b.incident).toMatchObject({
        source: "guardduty",
        ref: id,
        severity: "critical",
        status: "open",
        startedAt: Date.parse("2026-12-30T05:00:00Z"),
        startKnown: true,
        endedAt: null,
      });
      expect(b.services).toMatchObject({ state: "known", rows: [{ id: "payments" }] });
      expect(text).toContain("GuardDuty incident (critical, open)");
    }
  });

  test("a closed one ends when Nimbus noticed it", () => {
    expect(brief(threat(db, { archived: true })).b.incident).toMatchObject({
      status: "archived",
      endedAt: NOW,
    });
  });

  test("its addresses and its session's name find the sign-ins that belong to it", () => {
    const id = threat(db, {
      resource: accessKeyResource(),
      action: { ActionType: "AWS_API_CALL", AwsApiCallAction: remote("9.9.9.9") },
    });
    signIn({ uuid: "by-name" });
    signIn({ uuid: "by-address", ip: "9.9.9.9", actorLogin: "else@example.com" });
    signIn({ uuid: "neither", ip: "1.1.1.1", actorLogin: "else@example.com" });
    const { b } = brief(id, ON, Date.parse("2026-12-30T09:00:00Z"));
    expect(b.signInEvents.total).toBe(2);
    expect(b.indicators.rows).toMatchObject([
      { value: "9.9.9.9", count: 2, seenIn: ["guardduty", "okta"] },
      { value: "8.8.4.4" },
    ]);
  });

  test("its own record: found by it, named with its command, and no runbook is asked for", () => {
    const id = threat(db);
    expect(brief(id).b.record).toBeNull();
    const made = assembleThreat({ db, configs: new Map() }, id, NOW);
    const recordId = made.outcome === "missing" ? "" : made.recordId;
    const everyRunbook = () => {
      throw new Error("a runbook was asked for");
    };
    for (const wanted of [id, recordId]) {
      const { b, text } = brief(wanted, ON, NOW, everyRunbook);
      expect(b.incident.ref).toBe(id);
      expect(b.record).toEqual({ id: recordId, status: "open" });
      expect(b.runbooks.total).toBe(0);
      expect(b.commands).toEqual([`nimbus incident show ${recordId}`]);
      expect(text).toContain(recordId);
      expect(text).toContain(
        "None: runbooks are for outages, and this is the record of a security threat.",
      );
    }
  });

  test("a hostile name does no harm", () => {
    const { text } = brief(threat(db, { title: `x\u202e](https://evil.example) ${ACCESS_KEY}` }));
    expect(text).not.toContain("\u202e");
    expect(text).not.toContain(ACCESS_KEY);
    expect(text).not.toMatch(UNESCAPED_LINK);
    expect(text).not.toContain("https://evil");
  });
});

describe("what is said of GuardDuty itself", () => {
  test("in order", () => {
    const id = threat(db);
    guarddutySynced(db, readAt("eu-west-1"));
    const { source, text } = brief(id);
    expect(source).toEqual({ source: "guardduty", state: "ok", lastSyncMs: NOW, cut: false });
    expect(text).not.toContain("not read whole in");
  });

  test("a new Region and a refused one", () => {
    const id = threat(db);
    guarddutySynced(db, readAt("eu-west-1"), readAt("us-east-1", { state: "not_allowed" }));
    const regions = ["eu-west-1", "us-east-1", "us-west-2"];
    const { source, text } = brief(id, { kind: "on", regions });
    expect(source?.state).toBe("partly_read");
    expect(text).toContain(
      "GuardDuty was not read whole in: us-east-1 (not allowed), us-west-2 (not read yet).",
    );
  });

  test("switched off: said above the summary, with the setting as the remedy", () => {
    const id = threat(db);
    guarddutySynced(db, readAt("eu-west-1"));
    const { b, source, text } = brief(id, { kind: "off" });
    expect(source?.state).toBe("off");
    expect(text).toContain("GuardDuty is switched off: what it says is from");
    expect(b.gaps.find((g) => g.detail.includes("guardduty"))?.remediation).toContain(
      "set `guardduty = true`",
    );
  });

  test("a mistake in the settings is no switch", () => {
    const id = threat(db);
    const { b, text } = brief(id, { kind: "refused" });
    expect(text).toContain("GuardDuty is not read, because its settings hold a mistake");
    expect(b.gaps.find((g) => g.detail.includes("guardduty"))?.remediation).toContain(
      "nimbus config explain aws_security",
    );
  });

  test("an incident of another source does not speak of it", () => {
    synced(db, "aws");
    signIn({});
    const { source, text } = brief("okta:ev-1", { kind: "off" });
    expect(source).toBeUndefined();
    expect(text).not.toMatch(/guardduty/i);
  });
});
