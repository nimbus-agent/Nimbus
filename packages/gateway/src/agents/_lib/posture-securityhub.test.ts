import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PostureTarget } from "../../config/posture-toml.ts";
import {
  ACCOUNT,
  check,
  vulnerability,
} from "../../connectors/securityhub/testing/hub-findings.ts";
import { runPosture } from "../posture.ts";
import { ON, threat } from "./__fixtures__/guardduty-seed.ts";
import { synced } from "./__fixtures__/posture-seed.ts";
import { freshDb, NOW } from "./__fixtures__/security-seed.ts";
import { HUB_ON, hubFinding, hubReadAt, hubSynced } from "./__fixtures__/securityhub-seed.ts";
import type { AwsSecuritySetting } from "./aws-security-coverage.ts";
import { contractViolations } from "./brief-contract.ts";
import { resolvePostureScope } from "./posture-scope.ts";
import { renderPosture } from "./render.ts";

const OFF: AwsSecuritySetting = { kind: "off" };
let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => db.close());

type Opts = {
  readonly hub?: AwsSecuritySetting;
  readonly guardduty?: AwsSecuritySetting;
  readonly target?: string;
  readonly targets?: readonly PostureTarget[];
};

async function brief({ hub = HUB_ON, guardduty = OFF, target, targets = [] }: Opts = {}) {
  const resolved = resolvePostureScope(db, targets, target);
  if (!resolved.ok) throw new Error(resolved.message);
  const b = await runPosture(
    {},
    {
      db,
      scope: resolved.scope,
      services: [],
      trivyEnabled: true,
      guardduty,
      securityHub: hub,
      accountsNamed: 1,
      projectRepos: {},
      notify: () => {},
      sessionId: "s",
      now: () => NOW,
    },
  );
  const text = renderPosture(b);
  expect(contractViolations(b, text)).toEqual([]);
  const source = b.coverage.sources.find((s) => s.source === "securityhub");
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

test("a check and a vulnerability are cloud risks, with resource, account and Region", async () => {
  const failed = hubFinding(db, check(1));
  const cve = hubFinding(db, vulnerability(2));
  hubSynced(db, hubReadAt("eu-west-1"));
  const { b, text, source } = await brief();
  expect(b.top).toMatchObject([
    {
      id: cve,
      lane: "cloud",
      source: "securityhub",
      severity: "critical",
      resource: "i-0abc",
      exploitability: { value: 1.5, known: true, why: "known exploit" },
    },
    {
      id: failed,
      resource: "invoices-1",
      place: "production, eu-west-1",
      exploitability: { value: 1, why: "no exploit signal" },
    },
  ]);
  expect(source?.state).toBe("ok");
  expect(text).toContain("· Security Hub · securityhub:");
});

test("one check in two standards is listed once", async () => {
  hubFinding(db, check(1));
  hubFinding(db, check(2, { Resources: check(1)["Resources"] }));
  expect((await brief()).ids).toHaveLength(1);
});

describe("whose finding it is", () => {
  test("an account by its id, or by the name Security Hub gives it, in any case", async () => {
    const id = hubFinding(db, check(1));
    for (const target of [ACCOUNT, "production"]) {
      expect((await brief({ target })).ids).toEqual([id]);
    }
    const { ids } = await brief({ target: "prod", targets: [cloud(["Production"])] });
    expect(ids).toEqual([id]);
    expect((await brief({ target: "prod", targets: [cloud(["210987654321"])] })).ids).toEqual([]);
  });

  test("GuardDuty's threats learn the account's name from it", async () => {
    hubFinding(db, check(1));
    const id = threat(db);
    const { b } = await brief({ guardduty: ON, target: "production" });
    expect(b.top.find((l) => l.id === id)?.place).toBe("production, eu-west-1");
  });

  test.each([
    ["a name nothing knows", cloud(["shop"]), "write the 12-digit id into `accounts`"],
    ["a Wiz project", cloud([], ["Payments"]), "Security Hub does not know Wiz projects"],
  ])("a target by %s: it says that something may be missing", async (_name, t, remedy) => {
    hubFinding(db, check(1, { AwsAccountName: undefined }));
    const { ids, b, text } = await brief({ target: "prod", targets: [t] });
    expect(ids).toEqual([]);
    expect(b.coverage.securityHubUnplaced).toBe(1);
    expect(text).toContain("1 open Security Hub finding is in an account");
    expect(text).toContain(remedy);
  });

  test("a target without a cloud account does not look at it", async () => {
    hubFinding(db, check(1));
    const targets = [{ ...cloud([]), cluster: true }];
    const { ids, source, b } = await brief({ target: "prod", targets });
    expect([ids, source]).toEqual([[], undefined]);
    expect(b.gaps.map((g) => g.detail)).toContain(
      "This target names no cloud account, so Wiz findings and Security Hub findings were not looked at.",
    );
  });
});

describe("what was not read", () => {
  test("partly read: nothing found is not nothing there", async () => {
    synced(db, "wiz");
    hubSynced(db, hubReadAt("eu-west-1", { state: "cut", lowestWhole: "critical" }));
    const { source, text } = await brief();
    expect(source?.state).toBe("partly_read");
    expect(text).toContain("Security Hub was not read whole in: eu-west-1 (");
    expect(text).toContain("in what could be read");
  });

  test("switched off: a gap for who has AWS; with old findings it is a source that says so", async () => {
    expect((await brief({ hub: OFF })).text).not.toContain("Security Hub");
    synced(db, "aws");
    expect((await brief({ hub: OFF })).b.gaps.map((g) => g.detail)).toContain(
      "AWS Security Hub is switched off, so its findings are not read.",
    );
    hubFinding(db, check(1));
    const { source, text } = await brief({ hub: OFF });
    expect(source?.state).toBe("off");
    expect(text).toContain("Security Hub is switched off");
  });
});
