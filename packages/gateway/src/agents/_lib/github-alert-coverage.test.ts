import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type AlertMemory,
  encodeAlertMemory,
  type ListState,
  NOT_READ_YET,
  type RepoMemory,
} from "../../connectors/github-security/read-state.ts";
import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../../sync/scheduler-store.ts";
import { DAY, freshDb, NOW, snyk, view } from "./__fixtures__/security-seed.ts";
import { contractViolations } from "./brief-contract.ts";
import { githubAlertCoverage, wholeReadRepos } from "./github-alert-coverage.ts";
import { renderSecurity } from "./render/security.ts";
import { reposWithoutFindings } from "./security-coverage.ts";
import { deployCheckOf } from "./security-incident-services.ts";
import { buildSecurityBrief } from "./security-queries.ts";
import type { SecurityInput } from "./security-types.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
});
afterEach(() => {
  db.close();
});

type States = readonly [ListState, ListState, ListState];
const ALL_READ: States = ["read", "read", "read"];
const HOUR = 3_600_000;

function repo(name: string, states: States, unwatchedSince: number | null = null): RepoMemory {
  const list = (state: ListState) => {
    if (state === "not_read_yet") return NOT_READ_YET;
    const completeMs = state === "read" || state === "cut" ? NOW - DAY : null;
    return { state, completeMs, attemptMs: NOW - DAY, wholeMs: completeMs };
  };
  const [dependabot, code, secret] = states;
  return {
    name,
    lists: { dependabot: list(dependabot), code: list(code), secret: list(secret) },
    unwatchedSince,
  };
}

function connect(memory: AlertMemory | null, health = "healthy"): void {
  dbRun(
    db,
    "INSERT OR REPLACE INTO sync_state (connector_id, last_sync_at, configured, health_state) VALUES ('github_security', ?, 1, ?)",
    [NOW - DAY, health],
  );
  upsertSchedulerRegistration(db, "github_security", 600_000, NOW, false);
  if (memory !== null) setSchedulerCursor(db, "github_security", encodeAlertMemory(memory));
}
const memory = (...repos: RepoMemory[]): AlertMemory => ({ repos, dropped: 0 });

const views = [view("pay", ["github:acme/api", "github:acme/web"]), view("lab", ["gitlab:acme/x"])];
function report(input: SecurityInput = {}): { md: string; gaps: string } {
  const brief = {
    ...buildSecurityBrief(db, input, { views, projectRepos: {}, now: NOW }),
    latencyMs: 0,
  };
  return { md: renderSecurity(brief), gaps: JSON.stringify(brief.gaps) };
}

describe("a target that is not the whole index", () => {
  test("one line per repository says what was read of each list", () => {
    connect(
      memory(
        repo("Acme/API", ["read", "not_allowed", "off"]),
        repo("acme/web", ["cut", "failed", "off_or_not_allowed"]),
      ),
    );
    const { md } = report({ target: "pay" });
    expect(md).toContain(
      "- github:acme/api: Dependabot read; code scanning not allowed; leaked secrets off\n",
    );
    expect(md).toContain(
      "- github:acme/web: Dependabot read in part; code scanning could not be read; leaked secrets off or not allowed\n",
    );
    expect(md.split("## Summary")[0]).toContain(
      "_GitHub's alerts were not all read for 2 of 2 repositories; see Coverage._",
    );
  });

  test("one that is not watched is named, with what to do", () => {
    connect(memory(repo("acme/api", ALL_READ)));
    const { md, gaps } = report({ target: "pay" });
    expect(md).toContain("- github:acme/web: GitHub's alerts are not read for this repository\n");
    expect(md).toContain("were not all read for 1 of 2 repositories");
    expect(gaps).toContain("[github] watch_repos");
  });

  test("all read: no sentence, and a repository without findings was looked at", () => {
    connect(memory(repo("acme/api", ALL_READ), repo("acme/web", ALL_READ)));
    const { md, gaps } = report({ target: "pay" });
    expect(md).not.toContain("not all read");
    expect(md).not.toContain("no scanner findings in any state");
    expect(gaps).not.toContain("watch_repos");
  });

  test("what was last read days ago is not taken for read", () => {
    connect(memory(repo("acme/api", ALL_READ), repo("acme/web", ALL_READ)));
    const at = (now: number) => {
      const built = buildSecurityBrief(db, { target: "pay" }, { views, projectRepos: {}, now });
      return renderSecurity({ ...built, latencyMs: 0 });
    };
    expect(at(NOW + 23 * HOUR)).not.toContain("not all read");
    const late = at(NOW + 25 * HOUR);
    expect(late).toContain("were not all read for 2 of 2 repositories");
    expect(late).toContain(
      "- github:acme/api: Dependabot last read days ago; code scanning last read days ago;",
    );
    expect(late).toContain("- github:acme/api: no scanner findings in any state");
  });

  test("before the first read no repository is called unwatched", () => {
    connect(null);
    const { md, gaps } = report({ target: "pay" });
    expect(md).toContain("_GitHub's alerts have not been read yet._");
    expect(md).toContain("- github:acme/api: Dependabot not read yet; code scanning not read yet;");
    expect(gaps).not.toContain("watch_repos");
  });

  test("a target without a GitHub repository says nothing of them", () => {
    connect({ repos: [repo("acme/api", ["failed", "failed", "failed"])], dropped: 9 });
    const { md, gaps } = report({ target: "lab" });
    expect(md).not.toContain("GitHub's alerts");
    expect(gaps).not.toContain("watch_repos");
  });

  test("the repositories beyond the fifty are no matter of one target", () => {
    connect({ repos: [repo("acme/api", ALL_READ), repo("acme/web", ALL_READ)], dropped: 9 });
    expect(report({ target: "pay" }).md).not.toContain("not all read");
  });
});

describe("the whole index", () => {
  test("one line per list, with counts", () => {
    connect({
      repos: [
        repo("acme/api", ["read", "not_allowed", "off"]),
        repo("acme/web", ["read", "not_allowed", "read"]),
        repo("acme/old", ["failed", "failed", "failed"], NOW - 1000),
      ],
      dropped: 0,
    });
    const { md, gaps } = report();
    expect(md).toContain("- GitHub Dependabot: read for 2 repositories\n");
    expect(md).toContain("- GitHub code scanning: not allowed for 2 repositories\n");
    expect(md).toContain("- GitHub leaked secrets: read for 1 repository, off for 1\n");
    expect(md).toContain("were not all read for 2 of 2 repositories");
    expect(gaps).toContain("Code scanning alerts");
    expect(gaps).toContain("security_events");
    expect(gaps).not.toContain("Secret scanning alerts");
  });

  test("the ones beyond the fifty are not read, and it says so", () => {
    connect({ repos: [repo("acme/api", ALL_READ)], dropped: 1 });
    const { md } = report();
    expect(md).toContain(
      "_GitHub's alerts were not all read for 1 of 2 repositories; see Coverage._",
    );
    expect(md).toContain(
      "- GitHub: 1 more watched repository is not read, because at most 50 are\n",
    );
  });

  test("no repository is watched", () => {
    connect(memory());
    const { md, gaps } = report();
    expect(md).toContain("_No GitHub repository is watched, so GitHub's alerts are not read._");
    expect(gaps).toContain("[github] watch_repos");
  });

  test("nothing was read yet", () => {
    connect(null);
    expect(report().md).toContain("_GitHub's alerts have not been read yet._");
  });
});

test("not connected: the hint is GitHub's own sign-in, and nothing counts as read", () => {
  const { md, gaps } = report({ target: "pay" });
  expect(md).toContain("_GitHub is not connected: its findings are absent._");
  expect(gaps).toContain("nimbus connector auth github`");
  expect(gaps).not.toContain("auth github_security");
  expect(githubAlertCoverage(db, "all", NOW)).toBeNull();
  setSchedulerCursorOnly(memory(repo("acme/api", ALL_READ)));
  expect(wholeReadRepos(db, NOW).size).toBe(0);
});

function setSchedulerCursorOnly(m: AlertMemory): void {
  upsertSchedulerRegistration(db, "github_security", 600_000, NOW, false);
  setSchedulerCursor(db, "github_security", encodeAlertMemory(m));
}

test("a model may not leave the sentence out", () => {
  connect(memory(repo("acme/api", ["read", "off", "read"])));
  const built = buildSecurityBrief(db, {}, { views, projectRepos: {}, now: NOW });
  const brief = { ...built, latencyMs: 0 };
  const md = renderSecurity(brief);
  expect(contractViolations(brief, md)).toEqual([]);
  const without = md.replace(/^_GitHub's alerts were not all read.*$/m, "");
  expect(contractViolations(brief, without).length).toBeGreaterThan(0);
});

describe("a repository without findings", () => {
  test.each<[string, States, boolean]>([
    ["all three read", ALL_READ, true],
    ["one cut", ["cut", "read", "read"], false],
    ["one off", ["read", "off", "read"], false],
    ["one not allowed", ["read", "read", "not_allowed"], false],
    ["not read yet", ["not_read_yet", "read", "read"], false],
  ])("%s", (_name, states, lookedAt) => {
    connect(memory(repo("Acme/API", states)));
    expect(reposWithoutFindings(db, ["github:acme/api"], {}, NOW)).toEqual(
      lookedAt ? [] : ["github:acme/api"],
    );
  });

  test("in its last day it no longer counts", () => {
    connect(memory(repo("acme/api", ALL_READ, NOW - 1000)));
    expect(reposWithoutFindings(db, ["github:acme/api"], {}, NOW)).toEqual(["github:acme/api"]);
  });
});

describe("the check of an incident's deployments", () => {
  const check = (...repos: string[]) => {
    const { read, unread } = deployCheckOf(
      db,
      { state: "known", ids: ["pay"], repos } as never,
      {
        from: 0,
        to: NOW,
      },
      NOW,
    );
    const has = (l: readonly string[]) => l.includes("GitHub");
    if (has(read)) return "read";
    return has(unread) ? "unread" : "not named";
  };

  test("read only when every GitHub repository of the services was", () => {
    connect(memory(repo("acme/api", ALL_READ), repo("acme/web", ["read", "off", "read"])));
    expect(check("github:acme/api")).toBe("read");
    expect(check("github:acme/api", "gitlab:acme/x")).toBe("read");
    expect(check("github:acme/api", "github:acme/web")).toBe("unread");
    expect(check("github:acme/unwatched")).toBe("unread");
    expect(check("gitlab:acme/x")).toBe("not named");
    expect(check()).toBe("not named");
  });

  test("a connector in trouble was not read; one that is not connected is not named", () => {
    expect(check("github:acme/api")).toBe("not named");
    connect(memory(repo("acme/api", ALL_READ)), "unauthenticated");
    expect(check("github:acme/api")).toBe("unread");
  });
});

describe("the findings themselves", () => {
  const item = (type: string, id: string, metadata: Record<string, unknown>) =>
    upsertIndexedItem(db, {
      service: "github_security",
      type,
      externalId: id,
      title: id,
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: { repo_urn: "github:acme/api", state: "open", ...metadata },
    });

  test("the rating of a secret is said to be Nimbus's", () => {
    item("secret_incident", "s1", { severity: "high" });
    item("secret_incident", "s2", { severity: "critical" });
    item("vulnerability", "v1", { severity: "high", package: "x", ecosystem: "npm" });
    snyk(db, { id: "1", repo: "acme/api" });
    const { md } = report();
    expect(md).toContain("high (Nimbus's rating) · reported by GitHub");
    expect(md).toContain("critical (Nimbus's rating) · reported by GitHub");
    expect(md).toMatch(/ {3}high · reported by GitHub/);
    expect(md).toMatch(/ {3}high · reported by Snyk/);
  });

  test("a CVE of code scanning may stand beside Dependabot's, and it says so", () => {
    expect(report().gaps).not.toContain("no package name");
    item("finding", "c1", { severity: "high", cve_id: "CVE-2023-54404", rule: "CVE-2023-54404" });
    expect(report().gaps).toContain(
      "1 vulnerability from GitHub code scanning has no package name",
    );
    item("finding", "c2", { severity: "high", cve_id: "CVE-2023-54405", rule: "CVE-2023-54405" });
    expect(report().gaps).toContain(
      "2 vulnerabilities from GitHub code scanning have no package name",
    );
  });
});
