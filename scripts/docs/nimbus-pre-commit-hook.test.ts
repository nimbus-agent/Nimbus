// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are shell `${VAR}` text for the stubs, not JS templates.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../../packages/gateway/src/connectors/connector-sync-test-helpers.ts";
import { writeRun } from "../../packages/gateway/src/connectors/github-actions-sync/run-row.ts";
import { syncPagerdutyIncidentItems } from "../../packages/gateway/src/connectors/pagerduty-sync.ts";
import { LocalIndex } from "../../packages/gateway/src/index/local-index.ts";
import { rpcIndexQueryItems } from "../../packages/gateway/src/ipc/query-items-rpc.ts";

// Runs `docs/templates/nimbus-pre-commit.sh` with a stub `nimbus` that prints rows
// written by the sync code and read back through `index.queryItems`.

const HOOK = fileURLToPath(new URL("../../docs/templates/nimbus-pre-commit.sh", import.meta.url));
const BRANCH = "feature/pay";

// A bare "bash" on Windows can be the WSL launcher.
const BASH =
  process.platform === "win32"
    ? join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Git", "usr", "bin", "bash.exe")
    : "/bin/bash";

const HAS_JQ = Bun.which("jq") !== null;
// GitHub's runners ship jq, so on CI a missing jq is a failure and not a skip.
const SKIP_JQ_CASES = !HAS_JQ && !process.env["CI"];
const jqCases = SKIP_JQ_CASES ? "needs jq, which this machine does not have" : "with jq";

const root = mkdtempSync(join(tmpdir(), "nimbus-pre-commit-"));
const repo = join(root, "repo");
// Git sets GIT_DIR and friends inside a hook, and the tests can run from pre-push.
const env: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/^(GIT_|NIMBUS_HOOK_)/.test(k)),
);

beforeAll(() => {
  mkdirSync(repo);
  for (const args of [
    ["init", "--quiet"],
    ["symbolic-ref", "HEAD", `refs/heads/${BRANCH}`],
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
    ].concat(["commit", "--quiet", "--allow-empty", "--no-verify", "-m", "start"]),
  ]) {
    const r = spawnSync("git", args, { cwd: repo, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Incident = { priority: string; status: string };
type Run = { branch: string; conclusion: string };

/** What `nimbus query --json` would print for each of the hook's two queries. */
function indexRows(incidents: Incident[], runs: Run[]) {
  const db = createMemoryIndexDb();
  try {
    const now = Date.now();
    const at = new Date(now - 60_000).toISOString();
    syncPagerdutyIncidentItems(
      syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty"),
      incidents.map((i, n) => ({
        id: `PD${n}`,
        title: "Checkout is down",
        status: i.status,
        priority: { name: i.priority },
        created_at: at,
        updated_at: at,
      })),
      at,
      now,
      new Map(),
    );
    const actions = syncTestContext(db, EMPTY_NIMBUS_VAULT, "github_actions");
    runs.forEach((run, n) => {
      const raw = {
        name: "CI",
        status: "completed",
        conclusion: run.conclusion,
        head_branch: run.branch,
        created_at: at,
        updated_at: at,
      };
      writeRun(actions, "acme/shop", raw, n + 1, now);
    });
    const query = (service: string, type: string): string => {
      const result = rpcIndexQueryItems(
        { services: [service], types: [type], sinceMs: now - 3_600_000, limit: 1000 },
        new LocalIndex(db),
      ) as { items: unknown[] };
      return JSON.stringify(result.items, null, 2);
    };
    return {
      pagerduty: query("pagerduty", "incident"),
      github_actions: query("github_actions", "ci_run"),
    };
  } finally {
    db.close();
  }
}

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}`, { mode: 0o755 });
}

type Options = {
  incidents?: Incident[];
  runs?: Run[];
  env?: Record<string, string>;
  /** Only the stubs on PATH, so that no installed jq is found. */
  bare?: boolean;
  /** A stand-in for jq, for what can be checked without the real one. */
  fakeJq?: string;
};

function runHook(o: Options) {
  const stubs = mkdtempSync(join(root, "stubs-"));
  const rows = indexRows(o.incidents ?? [], o.runs ?? []);
  writeFileSync(join(stubs, "pagerduty.json"), rows.pagerduty);
  writeFileSync(join(stubs, "github_actions.json"), rows.github_actions);
  script(
    join(stubs, "nimbus"),
    [
      'echo "$*" >> "${0%/*}/calls"',
      'case "$*" in',
      '  *"--service pagerduty"*) cat "${0%/*}/pagerduty.json" ;;',
      '  *"--service github_actions"*) cat "${0%/*}/github_actions.json" ;;',
      "esac",
      "",
    ].join("\n"),
  );
  if (o.fakeJq !== undefined) script(join(stubs, "jq"), o.fakeJq);
  const setPath = o.bare
    ? 'PATH="$(cd "$1" && pwd)"'
    : 'PATH="$(cd "$1" && pwd):/usr/bin:/bin:$PATH"';
  const r = spawnSync(
    BASH,
    ["-c", `${setPath}; export PATH; exec "$BASH" "$2"`, "_", stubs.replaceAll("\\", "/"), HOOK],
    { cwd: repo, env: { ...env, ...o.env }, encoding: "utf8" },
  );
  const calls = join(stubs, "calls");
  return {
    status: r.status,
    stderr: r.stderr,
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
  };
}

const openP1: Incident = { priority: "P1", status: "triggered" };
const failedHere: Run = { branch: BRANCH, conclusion: "failure" };
const BLOCK_INCIDENT = { NIMBUS_HOOK_BLOCK_ON_INCIDENT: "1" };
const BLOCK_CI = { NIMBUS_HOOK_BLOCK_ON_FAILING_CI: "1" };

describe("nimbus-pre-commit.sh", () => {
  test("the rows the hook reads carry these fields under rawMeta", () => {
    const rows = indexRows([openP1], [failedHere]);
    expect(JSON.parse(rows.pagerduty)[0].rawMeta).toMatchObject({
      severity: "P1",
      status: "triggered",
    });
    expect(JSON.parse(rows.github_actions)[0].rawMeta).toMatchObject({
      branch: BRANCH,
      conclusion: "failure",
    });
  });

  test("without jq it says so, checks nothing and exits 0", () => {
    const r = runHook({ bare: true, incidents: [openP1], env: BLOCK_INCIDENT });
    expect(r.stderr.trim()).toBe("[nimbus pre-commit] jq not on PATH; skipping checks.");
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([]);
  });

  test("asks for as many rows as one query can return", () => {
    const r = runHook({ fakeJq: "echo 0\n" });
    const queries = r.calls.filter((c) => c.startsWith("query "));
    expect(queries).toHaveLength(2);
    for (const query of queries) expect(query).toContain("--limit 1000");
    expect(r.status).toBe(0);
  });

  describe.skipIf(SKIP_JQ_CASES)(jqCases, () => {
    test("jq is installed", () => {
      expect(HAS_JQ).toBe(true);
    });

    test("an open P1 warns and lets the commit through", () => {
      const r = runHook({ incidents: [openP1] });
      expect(r.stderr).toContain("warn: active P1 incidents in last 24h (1).");
      expect(r.status).toBe(0);
    });

    test("an open P1 blocks when asked to, whatever the case of the name", () => {
      const r = runHook({
        incidents: [{ priority: "p1", status: "acknowledged" }],
        env: BLOCK_INCIDENT,
      });
      expect(r.stderr).toContain("BLOCK: active P1 incidents in last 24h (1).");
      expect(r.status).toBe(1);
    });

    test("a resolved P1 and an open P3 do not count", () => {
      const r = runHook({
        incidents: [
          { priority: "P1", status: "resolved" },
          { priority: "P3", status: "triggered" },
        ],
        env: BLOCK_INCIDENT,
      });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    });

    test("a failed run on this branch warns", () => {
      const r = runHook({ runs: [failedHere] });
      expect(r.stderr).toContain(`warn: failing CI runs on ${BRANCH} in last 4h (1).`);
      expect(r.status).toBe(0);
    });

    test("a failed run on this branch blocks when asked to", () => {
      const r = runHook({ runs: [failedHere], env: BLOCK_CI });
      expect(r.stderr).toContain(`BLOCK: failing CI runs on ${BRANCH} in last 4h (1).`);
      expect(r.status).toBe(1);
    });

    test("a failed run elsewhere and a passed run here do not count", () => {
      const r = runHook({
        runs: [
          { branch: "main", conclusion: "failure" },
          { branch: BRANCH, conclusion: "success" },
        ],
        env: BLOCK_CI,
      });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
    });
  });
});
