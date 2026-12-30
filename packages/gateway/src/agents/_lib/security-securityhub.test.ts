import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ACCESS_KEY } from "../../connectors/guardduty/testing/findings.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { check, vulnerability } from "../../connectors/securityhub/testing/hub-findings.ts";
import { synced } from "./__fixtures__/posture-seed.ts";
import { freshDb, NOW, UNESCAPED_LINK } from "./__fixtures__/security-seed.ts";
import { HUB_ON, hubFinding, hubReadAt, hubSynced } from "./__fixtures__/securityhub-seed.ts";
import type { AwsSecuritySetting } from "./aws-security-coverage.ts";
import { contractViolations } from "./brief-contract.ts";
import { renderSecurity } from "./render/security.ts";
import { deployCheckOf } from "./security-incident-services.ts";
import { buildSecurityBrief } from "./security-queries.ts";
import type { SecurityInput } from "./security-types.ts";

const OFF: AwsSecuritySetting = { kind: "off" };
let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => db.close());

function brief(securityHub: AwsSecuritySetting = HUB_ON, input: SecurityInput = {}) {
  const deps = { views: [], projectRepos: {}, now: NOW, securityHub };
  const b = { ...buildSecurityBrief(db, input, deps), latencyMs: 0 };
  const text = renderSecurity(b);
  expect(contractViolations(b, text)).toEqual([]);
  const lead = text.slice(0, text.indexOf("## Summary"));
  return { b, text, lead };
}
const REPO = { repo: "acme/api" };

describe("a finding of Security Hub", () => {
  test("says what it is about and where, under those without a repository", () => {
    const id = hubFinding(db, check(1));
    hubSynced(db, hubReadAt("eu-west-1"));
    const { b, text, lead } = brief();
    expect(b.unattributed.top).toMatchObject([
      { itemIds: [id], severity: "high", place: "invoices-1, production, eu-west-1" },
    ]);
    expect(text).toContain(
      "**high** S3 general purpose buckets should block public access — invoices-1, production, eu-west-1 ·",
    );
    expect(text).toContain("reported by Security Hub");
    expect(lead).not.toContain("Security Hub");
    expect(text).toMatch(/- Security Hub: connected, last synced \d/);
  });

  test("one check in two standards is one, a vulnerability on two machines two", () => {
    const { Resources } = check(1);
    hubFinding(db, check(1));
    hubFinding(db, check(2, { Resources }));
    hubFinding(db, vulnerability(3));
    hubFinding(db, vulnerability(4, { Resources: [{ Id: "i-2", Type: "AwsEc2Instance" }] }));
    expect(brief().b.unattributed.count).toBe(3);
  });

  test("the empty lists above point to them, and do not say that nothing has a fix", () => {
    hubFinding(db, vulnerability(1));
    const { text } = brief();
    expect(text).toContain("No open finding names a repository: see `## Unattributed`.");
    expect(text).toContain("No open finding on a repository has a fixed version.");
    expect(brief(HUB_ON, REPO).text).toContain("No open findings for this target.");
  });

  test("hostile names do no harm", () => {
    const evil = `x\u202e\u001b[2J](https://evil.example) ${ACCESS_KEY}`;
    hubFinding(
      db,
      check(1, {
        Title: evil,
        AwsAccountName: evil,
        Resources: [{ Id: evil, Tags: { Name: evil } }],
      }),
    );
    const { text } = brief();
    for (const hidden of ["\u202e", "\u001b", ACCESS_KEY]) expect(text).not.toContain(hidden);
    expect(text).not.toMatch(UNESCAPED_LINK);
  });

  test("a report about one repository says how many it leaves out, and nothing else of it", () => {
    hubFinding(db, check(1));
    hubFinding(db, check(2));
    const { b, text } = brief(HUB_ON, REPO);
    expect(b.unattributed).toMatchObject({ count: 2, top: [], leftOut: 2 });
    expect(b.coverage.securityHub).toBeNull();
    expect(b.coverage.sources.some((s) => s.source === "securityhub")).toBe(false);
    expect(text).toContain("2 open findings not attributed to any repo, index-wide");
    expect(text.match(/.*Security Hub.*/g)).toEqual([
      "2 of them are from Security Hub, which names no repository: `nimbus security` without a target shows them, and says what of Security Hub was not read.",
    ]);
  });
});

describe("what was not read is said above the summary", () => {
  test("Regions, each with its reason", () => {
    hubSynced(
      db,
      hubReadAt("eu-west-1", { state: "cut", lowestWhole: "critical", unreadable: 2 }),
      hubReadAt("eu-west-2", { state: "cut", lowestWhole: null }),
      hubReadAt("eu-west-3", { state: "unreadable", unreadable: 1 }),
      hubReadAt("us-east-1", { state: "not_enabled", readMs: null, attemptMs: NOW }),
      hubReadAt("us-east-2", { state: "not_allowed" }),
      hubReadAt("us-west-1", { readMs: NOW - 49 * 3_600_000 }),
    );
    const regions = ["eu-west-1", "eu-west-2", "eu-west-3", "us-east-1", "us-east-2", "us-west-1"];
    const { lead, text } = brief({ kind: "on", regions: [...regions, "us-west-2"] });
    expect(lead).toContain(
      "Security Hub was not read whole in: " +
        "eu-west-1 (it has more open findings than one read takes, only critical ones were read whole; 2 findings could not be read), " +
        "eu-west-2 (it has more open findings than one read takes, not even the critical ones were read whole), " +
        "eu-west-3 (1 finding could not be read), " +
        "us-east-1 (Security Hub is not switched on there), us-east-2 (not allowed), " +
        "us-west-1 (last read more than two days ago), us-west-2 (not read yet).",
    );
    expect(text).toContain("- Security Hub: partly read");
  });

  test("a failed run, a mistake in the section, no AWS", () => {
    hubSynced(db, hubReadAt("eu-west-1", { state: "failed", readMs: null }));
    transitionHealth(db, "securityhub", { type: "persistent_error", error: "x" });
    expect(brief().lead).toContain("Security Hub failed at its last sync");
    const refused = brief({ kind: "refused" });
    expect(refused.lead).toContain("Security Hub is not read, because its settings hold a mistake");
    expect(refused.b.gaps.map((g) => g.remediation)).toContain(
      "`nimbus config explain aws_security` names the mistake, then restart the gateway",
    );
    db.close();
    db = freshDb();
    const none = brief();
    expect(none.lead).toContain("Security Hub is not connected");
    expect(none.b.gaps.map((g) => g.remediation)).toContain("nimbus connector auth aws");
  });

  test("switched off: a gap for who has AWS, nothing for anybody else", () => {
    expect(brief(OFF).text).not.toContain("Security Hub");
    synced(db, "aws");
    const { b, text, lead } = brief(OFF);
    expect(b.gaps).toContainEqual({
      category: "missing_connector",
      detail: "AWS Security Hub is switched off, so its findings are not read.",
      remediation:
        "set `security_hub = true` under `[aws_security]` in nimbus.toml, then restart the gateway",
    });
    expect(lead).not.toContain("Security Hub");
    expect(text).not.toContain("- Security Hub:");
    expect(brief(OFF, REPO).text).not.toContain("Security Hub");
  });

  test("switched off with findings still stored: they are shown as old ones", () => {
    hubFinding(db, check(1));
    hubSynced(db, hubReadAt("eu-west-1"));
    const { b, lead, text } = brief(OFF);
    expect(b.unattributed.count).toBe(1);
    expect(lead).toContain("Security Hub is switched off: its findings are from");
    expect(text).toContain("\n- Security Hub is switched off\n");
  });
});

test("the deployment check of an incident never names it: it knows no repository", () => {
  hubFinding(db, check(1));
  hubSynced(db, hubReadAt("eu-west-1"));
  const services = { state: "known", ids: ["pay"], repos: ["github:acme/api"] } as never;
  const { read, unread } = deployCheckOf(db, services, { from: 0, to: NOW }, NOW);
  expect([...read, ...unread]).not.toContain("Security Hub");
});
