import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PostureTarget } from "../../config/posture-toml.ts";
import { ACCESS_KEY, findingId } from "../../connectors/guardduty/testing/findings.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { runPosture } from "../posture.ts";
import { guarddutySynced, ON, readAt, threat } from "./__fixtures__/guardduty-seed.ts";
import { synced, wiz } from "./__fixtures__/posture-seed.ts";
import { DAY, freshDb, NOW, UNESCAPED_LINK } from "./__fixtures__/security-seed.ts";
import type { AwsSecuritySetting } from "./aws-security-coverage.ts";
import { contractViolations } from "./brief-contract.ts";
import { resolvePostureScope } from "./posture-scope.ts";
import type { PostureInput } from "./posture-types.ts";
import { renderPosture } from "./render.ts";

const ACCOUNT = "123456789012";
const OFF: AwsSecuritySetting = { kind: "off" };
let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => db.close());

type Opts = PostureInput & {
  readonly setting?: AwsSecuritySetting;
  readonly target?: string;
  readonly targets?: readonly PostureTarget[];
};

async function brief({ setting = ON, target, targets = [], ...input }: Opts = {}) {
  const resolved = resolvePostureScope(db, targets, target);
  if (!resolved.ok) throw new Error(resolved.message);
  const b = await runPosture(input, {
    db,
    scope: resolved.scope,
    services: [],
    trivyEnabled: true,
    guardduty: setting,
    securityHub: { kind: "off" },
    accountsNamed: 1,
    projectRepos: {},
    notify: () => {},
    sessionId: "s",
    now: () => NOW,
  });
  const text = renderPosture(b);
  expect(contractViolations(b, text)).toEqual([]);
  const source = b.coverage.sources.find((s) => s.source === "guardduty");
  return { b, text, source, ids: b.top.map((l) => l.id) };
}
const cloud = (accounts: string[], wizProjects: string[] = []): PostureTarget => ({
  id: "prod",
  accounts,
  wizProjects,
  repos: [],
  cluster: false,
  criticality: null,
});

describe("a threat in the ranked list", () => {
  test("is a runtime risk that counts double, with its account and Region", async () => {
    const id = threat(db, { severity: 8 });
    guarddutySynced(db, readAt("eu-west-1"));
    const { b, text } = await brief();
    expect(b.top).toMatchObject([
      {
        id,
        lane: "runtime",
        source: "guardduty",
        severity: "high",
        place: `${ACCOUNT}, eu-west-1`,
        exploitability: { value: 2, known: true, why: "threat detected" },
      },
    ]);
    expect(b.lanes.runtime.total).toBe(1);
    expect(text).toContain("· GuardDuty · guardduty:");
  });

  test("only while it is open", async () => {
    threat(db, { archived: true });
    guarddutySynced(db, readAt("eu-west-1"));
    expect((await brief()).ids).toEqual([]);
  });

  test("has the account's name when Wiz knows it", async () => {
    threat(db);
    wiz(db, "1", { severity: "LOW" });
    const { b } = await brief();
    expect(b.top[0]?.place).toBe("aws-prod, eu-west-1");
  });

  test("a hostile name does no harm", async () => {
    threat(db, { title: `x\u202e\u001b[2J](https://evil.example) ${ACCESS_KEY}` });
    const { text } = await brief();
    for (const hidden of ["\u202e", "\u001b"]) expect(text).not.toContain(hidden);
    expect(text).not.toContain(ACCESS_KEY);
    expect(text).not.toMatch(UNESCAPED_LINK);
  });
});

describe("whose threat it is", () => {
  test("an account by its id, without Wiz", async () => {
    const id = threat(db);
    expect((await brief({ target: ACCOUNT })).ids).toEqual([id]);
    const targets = [cloud([ACCOUNT])];
    expect((await brief({ target: "prod", targets })).ids).toEqual([id]);
  });

  test("an account by the name Wiz gives it", async () => {
    const id = threat(db);
    wiz(db, "1");
    expect((await brief({ target: "aws-prod" })).ids).toContain(id);
    const { ids, b } = await brief({ target: "prod", targets: [cloud(["AWS-Prod"])] });
    expect(ids).toContain(id);
    expect(b.coverage.guarddutyUnplaced).toBe(0);
  });

  test.each<[string, PostureTarget, string | null]>([
    ["another account's id", cloud(["210987654321"]), null],
    [
      "a name, and nothing knows this account's",
      cloud(["aws-prod"]),
      "1 open GuardDuty threat is in an account that is known only by its number, so it may belong here and is not shown: write the 12-digit id into `accounts`.",
    ],
    [
      "a Wiz project, which GuardDuty does not know",
      cloud(["210987654321"], ["Payments"]),
      "1 open GuardDuty threat is in an account that `accounts` does not name, so it may belong here and is not shown: GuardDuty does not know Wiz projects.",
    ],
  ])("a target with %s", async (_name, t, said) => {
    threat(db);
    guarddutySynced(db, readAt("eu-west-1"));
    const { ids, b, text } = await brief({ target: "prod", targets: [t] });
    expect(ids).toEqual([]);
    expect(b.coverage.guarddutyUnplaced).toBe(said === null ? 0 : 1);
    if (said !== null) expect(text).toContain(said);
    expect(text.includes("may belong here")).toBe(said !== null);
  });

  test("asked for by a name on the command line, there is no table to write an id into", async () => {
    threat(db);
    threat(db, { id: findingId(2) });
    wiz(db, "1", { account_id: "210987654321", account_name: "staging" });
    const { text } = await brief({ target: "staging" });
    expect(text).toContain(
      "2 open GuardDuty threats are in accounts that are known only by their number, so they may belong here and are not shown: ask for the account by its 12-digit id.",
    );
  });

  test("a known name that is another one is not in doubt", async () => {
    threat(db);
    wiz(db, "1");
    const { b } = await brief({ target: "prod", targets: [cloud(["staging"])] });
    expect(b.coverage.guarddutyUnplaced).toBe(0);
  });

  test("a target without a cloud account does not look at it", async () => {
    threat(db);
    const targets = [{ ...cloud([]), cluster: true }];
    const { ids, source, text } = await brief({ target: "prod", targets });
    expect(ids).toEqual([]);
    expect(source).toBeUndefined();
    expect(text).toContain("so Wiz findings and GuardDuty threats were not looked at");
  });
});

describe("what was read", () => {
  test("every Region: nothing to say, and none open means none", async () => {
    synced(db, "wiz");
    synced(db, "kubernetes");
    guarddutySynced(db, readAt("eu-west-1"));
    const { text, source } = await brief();
    expect(source).toEqual({ source: "guardduty", state: "ok", lastSyncMs: NOW });
    expect(text).toContain("No open risks in Wiz and GuardDuty and Kubernetes.");
  });

  test("each Region that was not says why, and nothing is called free of risks", async () => {
    synced(db, "wiz");
    synced(db, "kubernetes");
    const names = [
      "eu-west-1",
      "us-east-1",
      "us-west-2",
      "ap-south-1",
      "eu-north-1",
      "sa-east-1",
      "ca-central-1",
    ];
    guarddutySynced(
      db,
      readAt("eu-west-1"),
      readAt("us-east-1", { state: "not_allowed" }),
      readAt("us-west-2", { state: "no_detector", detectorId: null, attemptMs: NOW }),
      readAt("ap-south-1", { state: "cut" }),
      readAt("eu-north-1", { completeMs: NOW - 3 * DAY }),
      readAt("ca-central-1", { state: "unreadable" }),
    );
    const { text, source } = await brief({ setting: { kind: "on", regions: names } });
    expect(source).toMatchObject({ state: "partly_read", lastSyncMs: NOW - 60_000 });
    expect(text).toContain(
      "GuardDuty was not read whole in: us-east-1 (not allowed), us-west-2 (GuardDuty is not switched on there), ap-south-1 (it has more open threats than one read takes), eu-north-1 (last read more than two days ago), sa-east-1 (not read yet), ca-central-1 (Nimbus could not read some of its findings).",
    );
    expect(text).toContain("- GuardDuty: partly read, last synced");
    expect(text).not.toContain("No open risks");
  });

  test("one refused Region fails every run; the others count as read all the same", async () => {
    guarddutySynced(db, readAt("eu-west-1"), readAt("us-east-1", { state: "not_allowed" }));
    transitionHealth(db, "guardduty", { type: "persistent_error", error: "x" });
    const regions = ["eu-west-1", "us-east-1"];
    const { source, text } = await brief({ setting: { kind: "on", regions } });
    expect(source?.state).toBe("partly_read");
    expect(text).not.toContain("GuardDuty failed at its last sync");
  });

  test("no Region could be read: the connector failed, and why", async () => {
    guarddutySynced(db, readAt("eu-west-1", { state: "not_allowed" }));
    transitionHealth(db, "guardduty", { type: "persistent_error", error: "x" });
    const { source, text } = await brief();
    expect(source?.state).toBe("failing");
    expect(text).toContain("GuardDuty failed at its last sync");
    expect(text).toContain("eu-west-1 (not allowed)");
  });

  test("the profile's own Region, before a run found its name", async () => {
    guarddutySynced(db);
    const { text } = await brief({ setting: { kind: "on", regions: [] } });
    expect(text).toContain("in: the profile's own Region (not read yet).");
  });

  test("switched on, but never ran: once, not per Region", async () => {
    const { source, text, b } = await brief();
    expect(source?.state).toBe("not_connected");
    expect(text).not.toContain("not read whole in");
    expect(b.gaps.find((g) => g.detail.includes("guardduty"))?.remediation).toBe(
      "nimbus connector auth aws",
    );
    synced(db, "aws");
    const { b: withAws } = await brief();
    expect(withAws.gaps.find((g) => g.detail.includes("guardduty"))?.remediation).toBe(
      "restart the gateway, then `nimbus connector sync guardduty`",
    );
  });
});

describe("switched off", () => {
  test("without AWS nobody reads a word about it", async () => {
    const { text, source } = await brief({ setting: OFF });
    expect(source).toBeUndefined();
    expect(text).not.toMatch(/guardduty/i);
  });

  test("with AWS connected: one gap that names the setting, and no line above the summary", async () => {
    synced(db, "aws");
    const { b, text, source } = await brief({ setting: OFF });
    expect(source).toBeUndefined();
    expect(b.gaps.filter((g) => /guardduty/i.test(g.detail))).toEqual([
      {
        category: "missing_connector",
        detail: "GuardDuty is switched off, so its threats are not read.",
        remediation:
          "set `guardduty = true` under `[aws_security]` in nimbus.toml, then restart the gateway",
      },
    ]);
    expect(text.indexOf("GuardDuty")).toBeGreaterThan(text.indexOf("## Summary"));
  });

  test("a section with a mistake: somebody wants it read, so it is said above the summary", async () => {
    synced(db, "wiz");
    synced(db, "kubernetes");
    const { b, text, source } = await brief({ setting: { kind: "refused" } });
    expect(source?.state).toBe("misconfigured");
    const line = text.indexOf("GuardDuty is not read, because its settings hold a mistake");
    expect(line).toBeGreaterThan(-1);
    expect(line).toBeLessThan(text.indexOf("## Summary"));
    expect(text).not.toContain("No open risks");
    expect(b.gaps.filter((g) => /guardduty/i.test(g.detail)).map((g) => g.remediation)).toEqual([
      "`nimbus config explain aws_security` names the mistake, then restart the gateway",
    ]);
  });

  test("threats still stored are shown, and said to be old", async () => {
    const id = threat(db);
    guarddutySynced(db, readAt("eu-west-1"));
    const { ids, source, text } = await brief({ setting: OFF });
    expect(ids).toEqual([id]);
    expect(source?.state).toBe("off");
    expect(text).toContain("GuardDuty is switched off: its findings are from");
    expect(text).not.toContain("not read whole in");
  });
});
