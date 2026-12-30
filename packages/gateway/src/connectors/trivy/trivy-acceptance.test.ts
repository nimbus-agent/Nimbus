// Phase 12 slice 3 acceptance, end to end through real SQLite:
// AC2 — a Snyk and a Trivy report of one CVE, package and attributed repository are ONE finding in
//       `nimbus security <service>`, naming both sources (the slice 2 brief, fed by the real pass);
// AC7 — when the sandbox cannot confine Trivy, the pass refuses with the reason and spawns nothing.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { deps as briefDeps, snyk, view } from "../../agents/_lib/__fixtures__/security-seed.ts";
import { emitSecurityBrief, runSecurity } from "../../agents/security.ts";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import {
  DAY,
  fakeSandbox,
  NOW,
  type TrivyHarness,
  trivyHarness,
  writeDb,
} from "../lazy-mesh/trivy-runner.test-helpers.ts";
import { createTrivyRunner } from "../lazy-mesh/trivy-runner.ts";
import {
  type FakeRunner,
  fakeRunner,
  type Workspace,
  workspace,
} from "./trivy-pass.test-helpers.ts";
import { lodashVuln } from "./trivy-report.test-helpers.ts";
import { createTrivySyncable } from "./trivy-syncable.ts";

describe("AC2: one finding from Snyk and Trivy", () => {
  let db: Database;
  let w: Workspace;
  let runner: FakeRunner;

  beforeEach(() => {
    db = openMemoryIndexDatabase();
    w = workspace();
    runner = fakeRunner();
  });
  afterEach(() => {
    db.close();
    w.cleanup();
  });

  test("the same CVE, package and attributed repo appear once in `nimbus security pay`, naming both", async () => {
    const pay = w.repo("pay");
    runner.scripts.set(pay, {
      ok: true,
      report: {
        SchemaVersion: 2,
        Results: [
          {
            Target: "package-lock.json",
            Class: "lang-pkgs",
            Type: "npm",
            Vulnerabilities: [lodashVuln()],
          },
        ],
      },
    });
    await createTrivySyncable({
      config: () => ({ ...defaultTrivyConfig(), enabled: true, offline: true }),
      cacheDir: join(w.base, "cache"),
      sandbox: { canConfine: () => null },
      runner,
      roots: () => ({ toml: [w.root(w.ws)], registered: [] }),
      remoteUrl: () => Promise.resolve("git@github.com:Acme/Pay.git"),
      now: () => NOW,
    }).sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
    snyk(db, { id: "1", cve: "CVE-2020-8203", pkg: "lodash", repo: "acme/pay", fix: "4.17.19" });

    const d = briefDeps([view("pay", ["github:acme/pay"])]);
    const ctx = {
      db,
      views: d.views,
      projectRepos: d.projectRepos,
      securityHub: { kind: "off" as const },
      sessionId: "s",
      now: () => NOW,
    };
    const brief = await runSecurity({ service: "pay" }, { ...ctx, notify: () => {} });
    expect(brief.totalOpen).toBe(1);
    expect(brief.top).toHaveLength(1);
    const line = brief.top[0];
    expect(line?.packageKey).toBe("npm:lodash");
    expect(line?.repoUrn).toBe("github:acme/pay");
    expect(line?.sources).toEqual(["snyk", "trivy"]);
    expect(line?.services).toEqual(["pay"]);

    const seen: unknown[] = [];
    await emitSecurityBrief({ service: "pay" }, { ...ctx, notify: (_m, p) => seen.push(p) });
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    const md = (seen[0] as { brief: string }).brief;
    expect(md).toContain("reported by Snyk + Trivy");
    // One numbered entry under Top findings (the same finding is listed again under Fixable now).
    const top = md.split("## Top findings")[1]?.split("\n## ")[0] ?? "";
    expect(top.match(/^\d+\. /gm)).toHaveLength(1);
    expect(md).toContain("- pay: high 1");
  });
});

describe("AC7: the sandbox cannot confine Trivy", () => {
  let h: TrivyHarness;
  let db: Database;
  let w: Workspace;

  beforeEach(() => {
    h = trivyHarness();
    db = openMemoryIndexDatabase();
    w = workspace();
    w.repo("pay");
  });
  afterEach(() => {
    db.close();
    w.cleanup();
    h.cleanup();
  });

  function wire(offline: boolean) {
    h.config = { ...h.config, offline };
    // Every child would succeed: only the refusal can keep them from running.
    const sb = fakeSandbox((call) => call.child.finish(0), { confine: "no host filter" });
    const runner = createTrivyRunner(h.deps(sb, { db }));
    const syncable = createTrivySyncable({
      config: () => h.config,
      cacheDir: h.cacheRoot,
      sandbox: sb,
      resolveBinary: () => h.bin,
      runner,
      roots: () => ({ toml: [w.root(w.ws)], registered: [] }),
      remoteUrl: () => Promise.resolve(null),
      now: () => NOW,
    });
    return { sb, syncable };
  }

  const nothingHappened = (sb: ReturnType<typeof fakeSandbox>) => {
    expect(sb.calls).toHaveLength(0);
    expect((db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n).toBe(0);
    expect((db.query("SELECT COUNT(*) AS n FROM item").get() as { n: number }).n).toBe(0);
  };

  test("online: preflight and the pass refuse with the reason; no download, no row, no scan", async () => {
    const { sb, syncable } = wire(false);
    expect(syncable.preflight?.()).toBe(
      "the sandbox cannot confine Trivy on this machine: no host filter",
    );
    await expect(
      syncable.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null),
    ).rejects.toThrow("the sandbox cannot confine Trivy's database download: no host filter");
    nothingHappened(sb);
  });

  test("offline with a database present: the scan is refused with the reason; nothing spawns", async () => {
    writeDb(join(h.cacheRoot, "db"), NOW + DAY);
    const { sb, syncable } = wire(true);
    expect(syncable.preflight?.()).toBe(
      "the sandbox cannot confine Trivy on this machine: no host filter",
    );
    await expect(
      syncable.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null),
    ).rejects.toThrow(
      "trivy: no repository could be scanned: the sandbox cannot confine Trivy on this machine: no host filter",
    );
    nothingHappened(sb);
  });
});
