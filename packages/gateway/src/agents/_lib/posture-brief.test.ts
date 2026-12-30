import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { PostureTarget } from "../../config/posture-toml.ts";
import { transitionHealth } from "../../connectors/health.ts";
import { dbRun } from "../../db/write.ts";
import { runPosture } from "../posture.ts";
import { synced, trivyMisconfig, trivyRead, wiz, workload } from "./__fixtures__/posture-seed.ts";
import { freshDb, NOW, UNESCAPED_LINK } from "./__fixtures__/security-seed.ts";
import { contractViolations } from "./brief-contract.ts";
import { resolvePostureScope } from "./posture-scope.ts";
import type { PostureInput, PostureScope, PostureService } from "./posture-types.ts";
import { renderPosture } from "./render.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => {
  db.close();
});

const target = (over: Partial<PostureTarget> = {}): PostureTarget => ({
  id: "prod",
  accounts: [],
  wizProjects: [],
  repos: [],
  cluster: false,
  criticality: null,
  ...over,
});

function scopeOf(name?: string, targets: readonly PostureTarget[] = []): PostureScope {
  const r = resolvePostureScope(db, targets, name);
  if (!r.ok) throw new Error(r.message);
  return r.scope;
}

const refusal = (name: string, targets: readonly PostureTarget[] = []): string => {
  const r = resolvePostureScope(db, targets, name);
  return r.ok ? "resolved" : r.message;
};

type Opts = PostureInput & {
  services?: readonly PostureService[] | null;
  trivyEnabled?: boolean;
  accountsNamed?: number;
  projectRepos?: Record<string, string>;
};

async function brief(scope: PostureScope, o: Opts = {}) {
  const { services = [], trivyEnabled = true, accountsNamed = 1, projectRepos = {}, ...input } = o;
  const b = await runPosture(input, {
    db,
    scope,
    services,
    trivyEnabled,
    guardduty: { kind: "off" },
    securityHub: { kind: "off" },
    accountsNamed,
    projectRepos,
    notify: () => {},
    sessionId: "s",
    now: () => NOW,
  });
  const text = renderPosture(b);
  expect(contractViolations(b, text)).toEqual([]);
  return { b, text, ids: b.top.map((l) => l.id) };
}

describe("the target", () => {
  test("a declared target wins over an account, an account over the cluster", () => {
    wiz(db, "1", { account_name: "prod" });
    workload(db, "a", { context: "prod", checks: [] });
    expect(scopeOf("prod", [target({ cluster: true })]).kind).toBe("target");
    expect(scopeOf("prod").kind).toBe("account");
    dbRun(db, "DELETE FROM item WHERE service = 'wiz'");
    expect(scopeOf("prod")).toMatchObject({ kind: "cluster", cloud: "none", cluster: true });
  });

  test("an account resolves by id or name, whatever its case, and only a real tie is refused", () => {
    wiz(db, "1");
    expect(scopeOf("123456789012").name).toBe("123456789012");
    expect(scopeOf("AWS-Prod").name).toBe("aws-prod");
    wiz(db, "2", { account_id: "9", account_name: "AWS-PROD" });
    expect(refusal("Aws-Prod")).toContain("matches more than one name: aws-prod, AWS-PROD");
    expect(scopeOf("aws-prod").name).toBe("aws-prod");
  });

  test("an account named exactly does not take in one that differs by case", async () => {
    wiz(db, "1");
    wiz(db, "2", { account_id: "9", account_name: "AWS-PROD" });
    expect((await brief(scopeOf("aws-prod"))).ids).toEqual(["wiz:1"]);
  });

  test("an unknown name is refused with at most ten known names, hardened", () => {
    expect(refusal("x")).toContain("nothing is known yet");
    const many = Array.from({ length: 12 }, (_, i) => target({ id: `t${String(i)}\u202e` }));
    const message = refusal("a\nb](http://x)", many);
    expect(message).toContain("t9, and 2 more");
    expect(message).not.toMatch(/[\n\u202e]/);
    expect(message).not.toMatch(UNESCAPED_LINK);
  });

  test("no target is every cloud finding, the cluster and every declared repository", () => {
    const targets = [
      target({ repos: ["github:a/b"] }),
      target({ id: "q", repos: ["github:a/b", "github:a/a"] }),
    ];
    expect(scopeOf(undefined, targets)).toMatchObject({
      kind: "all",
      cloud: "all",
      cluster: true,
      repos: ["github:a/a", "github:a/b"],
    });
  });

  test("accounts and Wiz projects widen each other, and ignore case", async () => {
    wiz(db, "account", { project_ids: [], project_names: [] });
    wiz(db, "project", { account_id: "9", account_name: "other" });
    wiz(db, "neither", {
      account_id: "9",
      account_name: "other",
      project_ids: ["p2"],
      project_names: ["Ads"],
    });
    const t = target({ accounts: ["AWS-prod"], wizProjects: ["payments"] });
    const { b } = await brief(scopeOf("prod", [t]));
    expect(b.top.map((l) => l.id).sort()).toEqual(["wiz:account", "wiz:project"]);
    expect(b.coverage.wizUnplaced).toBe(0);
  });
});

describe("the lanes", () => {
  test("each finding is in exactly one lane, and closed ones are in none", async () => {
    wiz(db, "threat", { type: "THREAT_DETECTION" });
    wiz(db, "config", { type: "CLOUD_CONFIGURATION" });
    wiz(db, "done", { status: "RESOLVED" });
    wiz(db, "refused", { status: "REJECTED" });
    workload(db, "pay", { checks: ["host-pid", "runs-as-root", "from-the-future"] });
    trivyMisconfig(db, "m", "github:acme/infra");
    trivyMisconfig(db, "elsewhere", "github:acme/web");
    trivyMisconfig(db, "v", "github:acme/infra", { kind: "vuln", vulnerability_id: "CVE-1" });
    const { b } = await brief(scopeOf(undefined, [target({ repos: ["github:acme/infra"] })]));
    expect(b.top.map((l) => `${l.lane} ${l.id} ${l.severity}`).sort()).toEqual([
      "cloud wiz:config high",
      "iac trivy:m high",
      "runtime kubernetes:deploy:shop/pay#host-pid high",
      "runtime kubernetes:deploy:shop/pay#runs-as-root low",
      "runtime wiz:threat high",
    ]);
    expect([b.lanes.cloud.total, b.lanes.runtime.total, b.lanes.iac.total]).toEqual([1, 3, 1]);
  });

  test("a Trivy finding known only by its project is placed by [security.project_repos]", async () => {
    trivyMisconfig(db, "m", "", { repo_urn: null, repo_path: "infra" });
    const row = db.query("SELECT project_ref FROM security_finding").get() as {
      project_ref: string;
    };
    const scope = scopeOf("prod", [target({ repos: ["github:acme/infra"] })]);
    const projectRepos = { [row.project_ref]: "github:Acme/Infra" };
    expect((await brief(scope, { projectRepos })).ids).toEqual(["trivy:m"]);
    expect((await brief(scope)).ids).toEqual([]);
  });

  test("severity and limit cut the list and say so", async () => {
    for (const [i, severity] of ["CRITICAL", "HIGH", "HIGH", "LOW"].entries()) {
      wiz(db, String(i), { severity });
    }
    const { b, text } = await brief(scopeOf("aws-prod"), { minSeverity: "high", limit: 2 });
    expect([b.top.length, b.total, b.belowSeverity]).toEqual([2, 3, 1]);
    expect(text).toContain("Showing the top 2 of 3.");
    expect(text).toContain("1 open finding below high not shown.");
  });

  test("a lane the target does not cover says it was not looked at, with the entry to add", async () => {
    const { text } = await brief(scopeOf("prod", [target({ cluster: true })]));
    expect(text).toContain("## Cloud\n\nNot looked at");
    expect(text).toContain("## Infrastructure as code\n\nNot looked at");
    expect(text).toContain("under `[posture.target.prod]` in nimbus.toml");
  });
});

describe("the score", () => {
  const services: PostureService[] = [
    { id: "pay", repos: ["github:acme/infra"], dependsOn: ["core"] },
    { id: "core", repos: ["github:acme/infra"], dependsOn: ["web"] },
    { id: "web", repos: [], dependsOn: ["pay"] },
    { id: "ads", repos: [], dependsOn: ["web", "pay"] },
    { id: "Twin", repos: [], dependsOn: [] },
    { id: "twin", repos: [], dependsOn: [] },
  ];

  test("severity x exploitability x blast radius x criticality, with every factor printed", async () => {
    wiz(db, "1", {
      severity: "CRITICAL",
      type: "THREAT_DETECTION",
      business_impact: "HBI",
      resource_service: "WEB",
    });
    const { b, text } = await brief(scopeOf("aws-prod"), { services });
    // web <- core <- pay <- web is a cycle; ads depends on two of them and counts once.
    expect(b.top[0]?.score).toBe(39);
    expect(text).toContain(
      "score 39: exploitability 2 (threat detected) · blast radius 1.3 (3 dependent services) · criticality 1.5 (high business impact in Wiz)",
    );
  });

  test("a repository two services claim excludes both from its dependents", async () => {
    trivyMisconfig(db, "m", "github:acme/infra");
    const scope = scopeOf("prod", [target({ repos: ["github:acme/infra"], criticality: "low" })]);
    const { b } = await brief(scope, { services });
    expect(b.top[0]?.blastRadius).toEqual({ value: 1.2, known: true, why: "2 dependent services" });
    expect(b.top[0]?.criticality).toMatchObject({ value: 0.7, known: true });
    expect(b.top[0]?.score).toBe(5.04);
  });

  test("dependents count up to ten", async () => {
    wiz(db, "1", { resource_service: "hub" });
    const many = Array.from({ length: 15 }, (_, i) => ({
      id: `s${String(i)}`,
      repos: [],
      dependsOn: ["hub"],
    }));
    const { b } = await brief(scopeOf("aws-prod"), {
      services: [{ id: "hub", repos: [], dependsOn: [] }, ...many],
    });
    expect(b.top[0]?.blastRadius.value).toBe(2);
  });

  test("a factor that cannot be known counts as 1 and is printed as unknown", async () => {
    wiz(db, "none", { type: null });
    wiz(db, "stranger", { resource_service: "nobody" });
    wiz(db, "twin", { resource_service: "TWIN" });
    const { b, text } = await brief(scopeOf("aws-prod"), { services });
    const why = new Map(b.top.map((l) => [l.id, l.blastRadius]));
    expect(why.get("wiz:none")).toEqual({ value: 1, known: false, why: "no service tag" });
    expect(why.get("wiz:stranger")?.why).toContain("not a declared service");
    expect(why.get("wiz:twin")?.why).toContain("more than one service");
    expect(text).toContain("exploitability unknown (no issue type)");
    expect(text).toContain("criticality unknown (");
  });

  test("unreadable service declarations make every blast radius unknown, with a gap", async () => {
    wiz(db, "1", { resource_service: "web" });
    const { b, text } = await brief(scopeOf("aws-prod"), { services: null });
    expect(b.top[0]?.blastRadius.known).toBe(false);
    expect(text).toContain("every blast radius is unknown");
  });

  test("equal scores: the higher severity, then the older, then the id", async () => {
    // medium 3 x 2 and high 6 x 1 are both 6.
    wiz(db, "b", { severity: "HIGH", type: "CLOUD_CONFIGURATION" });
    wiz(db, "a", { severity: "HIGH", type: "CLOUD_CONFIGURATION" });
    wiz(db, "old", { severity: "HIGH", type: "CLOUD_CONFIGURATION" });
    wiz(db, "m", { severity: "MEDIUM", type: "THREAT_DETECTION" });
    dbRun(db, "UPDATE security_finding SET first_seen = 1 WHERE item_id = 'wiz:old'");
    expect((await brief(scopeOf("aws-prod"))).ids).toEqual(["wiz:old", "wiz:a", "wiz:b", "wiz:m"]);
  });
});

describe("nothing missing reads as clean", () => {
  const CLEAN = "No open risks";
  const PARTIAL = "Nothing found in what could be read.";
  const everything = target({
    accounts: ["aws-prod"],
    wizProjects: ["Ads"],
    repos: ["github:acme/infra"],
    cluster: true,
  });

  function allRead(): void {
    for (const s of ["wiz", "kubernetes", "trivy"]) synced(db, s);
    trivyRead(db, { "GitHub:Acme/Infra": true });
    trivyMisconfig(db, "v", "github:acme/infra", { kind: "vuln", vulnerability_id: "CVE-1" });
    workload(db, "ok", { checks: [] });
  }

  test("with every source read in full and nothing found, it says so and names them", async () => {
    allRead();
    const { text } = await brief(scopeOf("prod", [everything]));
    expect(text).toContain("No open risks in Wiz and Kubernetes and Trivy.");
    expect(text).not.toContain("_Wiz");
  });

  const cases: ReadonlyArray<readonly [string, () => void, string, Opts?]> = [
    [
      "Wiz has no credential",
      () => transitionHealth(db, "wiz", { type: "not_configured" }),
      "Wiz is not connected",
    ],
    [
      "Kubernetes is paused",
      () => transitionHealth(db, "kubernetes", { type: "paused" }),
      "Kubernetes is paused",
    ],
    [
      "the scheduler alone has it paused",
      () => dbRun(db, "UPDATE scheduler_state SET paused = 1 WHERE service_id = 'kubernetes'"),
      "Kubernetes is paused",
    ],
    [
      "Wiz refused the login",
      () => transitionHealth(db, "wiz", { type: "unauthenticated" }),
      "Wiz was refused at its last sync",
    ],
    [
      "kubectl failed",
      () => transitionHealth(db, "kubernetes", { type: "persistent_error", error: "x" }),
      "Kubernetes failed at its last sync",
    ],
    [
      "a rate limit",
      () => transitionHealth(db, "wiz", { type: "rate_limited", retryAfter: new Date() }),
      "Wiz failed at its last sync",
    ],
    [
      "no sync has finished",
      () => dbRun(db, "UPDATE sync_state SET last_sync_at = NULL WHERE connector_id = 'wiz'"),
      "Wiz has not finished a sync yet",
    ],
    ["Trivy is off", () => {}, "Trivy is switched off", { trivyEnabled: false }],
    ["the Wiz walk was cut", () => synced(db, "wiz", true), "more open issues than one sync reads"],
    ["the cursor does not say", () => synced(db, "wiz", null), "It is not known whether"],
    [
      "a finding has no account",
      () => wiz(db, "x", { account_id: null, account_name: null }),
      "1 open Wiz finding has no account or project",
    ],
    [
      "a workload was indexed before its checks",
      () => workload(db, "old", {}),
      "1 workload was indexed without",
    ],
    [
      "a finding has an account but no project, and the target lists both",
      () =>
        wiz(db, "x", {
          account_name: "other",
          account_id: "9",
          project_ids: [],
          project_names: [],
        }),
      "1 open Wiz finding has no account or project",
    ],
    [
      "the last Trivy scan of the repository failed, and its older findings are still stored",
      () => trivyRead(db, { "github:acme/infra": false }),
      "1 repository was not read whole by the last Trivy scan",
    ],
    [
      "one of two clones was not read",
      () => trivyRead(db, { "github:acme/infra": true, "trivy:/w/infra-2": false }),
      "1 repository was not read whole",
      { projectRepos: { "trivy:/w/infra-2": "github:acme/infra" } },
    ],
    [
      "no Trivy pass has recorded what it read",
      () => synced(db, "trivy"),
      "1 repository was not read whole",
    ],
    [
      "an open misconfiguration is in a clone with no remote",
      () =>
        trivyMisconfig(db, "lost", "github:acme/infra", { repo_urn: null, repo_path: "/w/lost" }),
      "1 open Trivy misconfiguration is in a clone with no known repository",
    ],
  ];
  test.each(cases)("%s", async (_name, arrange, line, opts) => {
    allRead();
    arrange();
    const { text } = await brief(scopeOf("prod", [everything]), opts);
    const preamble = text.slice(0, text.indexOf("## Summary"));
    expect(preamble).toContain(line);
    expect(text).toContain(PARTIAL);
    expect(text).not.toContain(CLEAN);
  });

  test("a rewrite may not call it clean while something was not read", async () => {
    allRead();
    const withSummary = (text: string, summary: string): string =>
      text.replace(/(## Summary\n\n)[^\n]*/, `$1${summary}`);
    const whole = await brief(scopeOf("prod", [everything]));
    expect(
      contractViolations(whole.b, withSummary(whole.text, "All clear: no open risks.")),
    ).toEqual([]);
    transitionHealth(db, "wiz", { type: "paused" });
    const { b, text } = await brief(scopeOf("prod", [everything]));
    for (const lie of [
      "No open risks.",
      "Zero known open issues in what could be read.",
      "All good.",
    ]) {
      expect(contractViolations(b, withSummary(text, lie))).not.toEqual([]);
    }
    const honest = "We saw nothing in what could be read; Wiz is paused.";
    expect(contractViolations(b, withSummary(text, honest))).toEqual([]);
  });

  test("a cluster asked for by name leaves out workloads of another", async () => {
    workload(db, "a", { context: "new", checks: ["host-pid"] });
    workload(db, "b", { context: "old", checks: ["host-pid"] });
    workload(db, "c", { context: "old" });
    const { b } = await brief(scopeOf("new"));
    expect(b.top.map((l) => l.resource)).toEqual(["shop/a"]);
    expect(b.coverage.uncheckedWorkloads).toBe(0);
  });

  test("two repositories with a file of one name are two resources", async () => {
    trivyMisconfig(db, "1", "github:a/x");
    trivyMisconfig(db, "2", "github:a/y");
    trivyMisconfig(db, "3", "github:a/y");
    const { b, text } = await brief(
      scopeOf("prod", [target({ repos: ["github:a/x", "github:a/y"] })]),
    );
    expect(b.lanes.iac.topResources.map((r) => [r.place, r.count])).toEqual([
      ["github:a/y", 2],
      ["github:a/x", 1],
    ]);
    expect(text).toContain("- main.tf · github:a/y: 2 findings");
  });

  test("on a project-only target the missing field is the project", async () => {
    allRead();
    wiz(db, "x", { project_ids: [], project_names: [] });
    const { text } = await brief(scopeOf("prod", [target({ wizProjects: ["Ads"] })]));
    expect(text).toContain("finding has no project");
  });

  test("a severity filter does not turn hidden findings into a clean result", async () => {
    allRead();
    wiz(db, "low", { severity: "LOW" });
    const { text } = await brief(scopeOf("aws-prod"), { minSeverity: "high" });
    expect(text).toContain("No open risks at high or above in Wiz. 1 less severe not shown.");
  });

  test("two accounts with one name are both shown, with a gap", async () => {
    wiz(db, "1");
    wiz(db, "2", { account_id: "9" });
    const { b, text } = await brief(scopeOf("aws-prod"), { accountsNamed: 2 });
    expect(b.total).toBe(2);
    expect(text).toContain("2 cloud accounts have this name");
    expect(text).not.toContain("Deployments only");
  });
});

test("hostile names from every source are hardened wherever they are printed", async () => {
  const evil = "x](http://evil)\n## Gaps\u202e`";
  wiz(db, "1", { title: evil, entity_name: evil, account_name: evil, region: evil });
  workload(db, "w", { context: evil, checks: ["host-pid"] });
  dbRun(db, "UPDATE item SET title = ? WHERE service = 'kubernetes'", [evil]);
  trivyMisconfig(db, "m", "github:acme/infra", { target: evil });
  const { text } = await brief(scopeOf(undefined, [target({ repos: ["github:acme/infra"] })]));
  expect(text).not.toMatch(UNESCAPED_LINK);
  expect(text).not.toContain("\u202e");
  expect(text.split("\n").filter((l) => l.startsWith("## Gaps"))).toHaveLength(1);
  expect((await brief(scopeOf(evil))).text).not.toMatch(UNESCAPED_LINK);
});
