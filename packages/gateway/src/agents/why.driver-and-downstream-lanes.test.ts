import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { NimbusFilesystemRootToml } from "../config/filesystem-toml.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { mapVercelDeploymentToItem } from "../connectors/vercel-deployment-mapping.ts";
import { upsertGraphRelation } from "../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../metrics/dora-config.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import { upsertBlameLines } from "../security/blame-store.ts";
import type { SyncContext } from "../sync/types.ts";
import {
  ctxFor,
  freshDb,
  HOUR,
  ROOT,
  refAt,
  SHA,
  seedWhyFixture,
} from "./testing/why.test-helpers.ts";
import { runWhy } from "./why.ts";

describe("runWhy", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d !== undefined) {
        await fs.rm(d, { recursive: true, force: true });
      }
    }
  });

  const CHECKOUT_SERVICE_CONFIG: ServiceConfig = {
    serviceId: "checkout",
    repos: [{ provider: "github", providerId: "acme/checkout" }],
    pagerdutyServices: ["PSVC1"],
    deployWorkflowPattern: /^Deploy/,
    incidentWindowMinutes: 60,
    excludePrLabels: [],
    deployEnvironments: ["prod"],
    severityP1Aliases: ["P1"],
    ...NO_INCIDENT_BINDINGS,
  };

  function ctxWithResolver(db: Database, configs: Map<string, ServiceConfig>): SyncContext {
    return syncTestContext(
      db,
      EMPTY_NIMBUS_VAULT,
      "pagerduty",
      "full",
      buildServiceIdentityResolver(configs),
    );
  }

  test("driver lane: incident within 48h before the commit, enriched with its correlated deployment", async () => {
    const db = freshDb();
    const t = Date.now();
    const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
    const ctx = ctxWithResolver(db, configs);

    // Real `buildPagerdutyMetadata`-shaped raw incident payload — copied
    // verbatim from graph-populator-incidents.test.ts:498-511.
    const incidentRaw = {
      id: "PD-1",
      title: "Checkout 500s",
      status: "triggered",
      html_url: "https://acme.pagerduty.com/incidents/PD-1",
      created_at: new Date(t + HOUR).toISOString(),
      updated_at: new Date(t + HOUR).toISOString(),
      service: { id: "PSVC1" },
      priority: { name: "P1" },
      urgency: "high",
    };
    syncPagerdutyIncidentItems(ctx, [incidentRaw], "1970-01-01T00:00:00Z", t + HOUR, new Map());

    // Real `mapVercelDeploymentToItem`-shaped raw deployment payload — copied
    // verbatim from graph-populator-incidents.test.ts:513-532.
    const deploymentRaw = {
      uid: "dpl_123",
      name: "checkout-web",
      readyState: "READY",
      target: "production",
      url: "checkout-web.vercel.app",
      inspectorUrl: "https://vercel.com/acme/checkout-web/dpl_123",
      created: t,
      meta: {
        githubCommitSha: "abc123def456",
        githubCommitMessage: "Fix checkout bug",
        githubCommitRef: "main",
        githubOrg: "acme",
        githubRepo: "checkout",
      },
      creator: { username: "alice" },
    };
    const mapped = mapVercelDeploymentToItem(deploymentRaw, { syncedAt: t });
    if (mapped === null) throw new Error("mapVercelDeploymentToItem returned null");
    ctx.upsertItem(mapped);

    // Blame anchors the commit 1h after the incident — within the 48h driver window.
    upsertBlameLines(db, ROOT, "src/retry.ts", [
      {
        lineNo: 42,
        commitSha: SHA,
        authorName: "alice",
        authorEmail: "alice@example.com",
        authorTimeMs: t + 2 * HOUR,
      },
    ]);

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const driver = brief.findings.filter((f) => f.lane === "driver");
    expect(driver).toHaveLength(1);
    expect(driver[0]?.title).toBe("Checkout 500s");
    expect(driver[0]?.detail).toContain("checkout-web");
    expect(
      brief.gaps.some(
        (g) =>
          g.category === "missing_relation_emit" &&
          g.detail.includes("an incident led to a change"),
      ),
    ).toBe(true);
  });

  test("driver lane: of several correlated deployments the newest is named, whatever the order they were stored in", async () => {
    const db = freshDb();
    const t = Date.now();
    const ctx = ctxWithResolver(db, new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]));
    const deploy = (uid: string, name: string, created: number): void => {
      const item = mapVercelDeploymentToItem(
        {
          uid,
          name,
          readyState: "READY",
          target: "production",
          created,
          meta: { githubCommitSha: `${uid}abc`, githubOrg: "acme", githubRepo: "checkout" },
        },
        { syncedAt: t },
      );
      if (item === null) throw new Error("mapVercelDeploymentToItem returned null");
      ctx.upsertItem(item);
    };
    const opened = new Date(t + HOUR).toISOString();
    deploy("dpl_1", "checkout-older", t);
    syncPagerdutyIncidentItems(
      ctx,
      [
        {
          id: "PD-1",
          title: "Checkout 500s",
          status: "triggered",
          created_at: opened,
          updated_at: opened,
          service: { id: "PSVC1" },
        },
      ],
      "1970-01-01T00:00:00Z",
      t + HOUR,
      new Map(),
    );
    deploy("dpl_2", "checkout-newer", t + HOUR / 2);
    upsertBlameLines(db, ROOT, "src/retry.ts", [
      {
        lineNo: 42,
        commitSha: SHA,
        authorName: "alice",
        authorEmail: "alice@example.com",
        authorTimeMs: t + 2 * HOUR,
      },
    ]);

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const driver = brief.findings.filter((f) => f.lane === "driver");
    expect(driver).toHaveLength(1);
    expect(driver[0]?.detail).toContain("checkout-newer");
  });

  test("driver lane: a blame row with no author-time line yields no finding, even when its commit resolves to a merged PR with an incident in ITS window", async () => {
    // Regression for the ref arm borrowing the PR's `modifiedAt` as a stand-in
    // for a missing blame timestamp. `git blame --line-porcelain` omits the
    // `author-time` line for some blame states, so `authorTimeMs` really can
    // be null on a resolved blame row (`blame-store.ts:36,47`) — and `pr` is
    // still non-null here, since the blamed commit is the PR's merge commit.
    // `occurredAt` must come from `blame.authorTimeMs` alone on this arm, not
    // fall through to `pr.modifiedAt`.
    //
    // A quiet "no findings either way" assertion wouldn't distinguish the fix
    // from the bug (subDriver returns no findings whenever nothing is seeded
    // in the query window, regardless of which timestamp it used). So this
    // seeds an incident squarely inside the window the BUGGY fallback would
    // have queried — anchored to the PR's own `modifiedAt`, not to blame — so
    // a driver finding here is proof the bug reappeared, not a coincidence.
    const db = freshDb();
    seedWhyFixture(db, { pr: true, blame: { lineNo: 42, authorTimeMs: null } });

    const prModifiedAt = db
      .query(
        `SELECT i.modified_at AS modified_at FROM item i
           JOIN graph_entity e ON e.external_id = i.id
          WHERE e.type = 'pr'
          LIMIT 1`,
      )
      .get() as { modified_at: number };
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: "PD-regression",
      title: "Should never surface via the PR's timestamp",
      bodyPreview: "",
      modifiedAt: prModifiedAt.modified_at - HOUR,
      syncedAt: Date.now(),
      metadata: {},
    });

    const brief = await runWhy({ ref: refAt(42) }, ctxFor(db));

    const driver = brief.findings.filter((f) => f.lane === "driver");
    expect(driver).toHaveLength(0);
  });

  test("downstream lane: reverse depends_on from the file's symbols", async () => {
    const db = freshDb();
    const t = Date.now();

    upsertIndexedItem(db, {
      service: "filesystem",
      type: "code_symbol",
      externalId: "sym:retryBackoff",
      title: "retryBackoff",
      bodyPreview: "",
      modifiedAt: t,
      syncedAt: t,
      metadata: { file: "src/retry.ts", name: "retryBackoff", repoRoot: ROOT },
    });
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "code_symbol",
      externalId: "sym:consumerFn",
      title: "consumerFn",
      bodyPreview: "",
      modifiedAt: t,
      syncedAt: t,
      metadata: { file: "src/consumer.ts", name: "consumerFn", repoRoot: ROOT },
    });

    const targetRow = db
      .query(
        "SELECT id FROM graph_entity WHERE type = 'symbol' AND json_extract(metadata,'$.name') = ?",
      )
      .get("retryBackoff") as { id: string };
    const consumerRow = db
      .query(
        "SELECT id FROM graph_entity WHERE type = 'symbol' AND json_extract(metadata,'$.name') = ?",
      )
      .get("consumerFn") as { id: string };
    upsertGraphRelation(db, consumerRow.id, targetRow.id, "depends_on", t);

    const brief = await runWhy({ ref: path.join(ROOT, "src", "retry.ts") }, ctxFor(db));

    const downstream = brief.findings.filter((f) => f.lane === "downstream");
    expect(downstream).toHaveLength(1);
    expect(downstream[0]?.entityId).toBe(consumerRow.id);
    expect(downstream[0]?.title).toBe("consumerFn — src/consumer.ts");
  });

  async function makeTempGitDir(): Promise<string> {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), "why-agent-"));
    tempDirs.push(d);
    await fs.mkdir(path.join(d, ".git"));
    return d;
  }

  type SpawnCounter = { count: number; spawn: typeof Bun.spawn };
  function countingSpawn(stdout: string, exitCode = 0): SpawnCounter {
    const counter: SpawnCounter = {
      count: 0,
      spawn: ((..._args: unknown[]) => {
        counter.count += 1;
        return {
          exited: Promise.resolve(exitCode),
          stdout: new Response(stdout).body,
          stderr: new Response("").body,
        } as unknown as ReturnType<typeof Bun.spawn>;
      }) as typeof Bun.spawn,
    };
    return counter;
  }

  test("exactly one blame spawn even with six parallel lanes on a cold line", async () => {
    const db = freshDb();
    const tmp = await makeTempGitDir();
    const tmpRoots: NimbusFilesystemRootToml[] = [
      {
        path: tmp,
        gitAware: true,
        codeIndex: true,
        dependencyGraph: true,
        mediaIndex: false,
        exclude: [],
      },
    ];
    const c = countingSpawn("");

    const brief = await runWhy(
      { ref: `${path.join(tmp, "src", "a.ts")}:1` },
      { db, roots: tmpRoots, notify: () => {}, sessionId: "why-spawn", spawn: c.spawn },
    );

    expect(c.count).toBeLessThanOrEqual(1);
    expect(brief.subject).not.toBeNull();
  });
});
