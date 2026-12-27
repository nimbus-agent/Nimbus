import { setSystemTime } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetLayeredConfigsForTests } from "../../../src/config/layered-config.ts";
import { createGithubActionsSyncable } from "../../../src/connectors/github-actions-sync.ts";
import { deterministicGraphEntityId } from "../../../src/graph/relationship-graph.ts";
import { buildSyncCapabilities } from "../../../src/sync/sync-capabilities.ts";
import type { SyncContext, SyncResult } from "../../../src/sync/types.ts";
import {
  type ConnectorSyncFixture,
  createConnectorSyncFixture,
} from "../../helpers/connector-sync-harness.ts";
import { ENSURE_MCP, seedGithubRepo } from "./github-actions-sync.test-helpers.ts";

export const ME = "me";
/** Someone else's project, with pull requests of the owner. */
export const FOREIGN = "big/project";
export const T0 = Date.parse("2026-12-26T10:00:00Z");
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

type Json = Record<string, unknown>;

export interface FakePull {
  branch: string;
  sha?: string;
  headOwner?: string | null;
  state?: string;
  updatedAt?: string;
  association?: string;
}

export interface FakeRun {
  id: number;
  full?: string;
  branch?: string;
  sha?: string;
  event?: string;
  /** Owner of the head repository; `null` when the fork is gone. */
  headOwner?: string | null;
  status?: string;
  conclusion?: string | null;
  createdMs?: number;
}

/** What GitHub knows, answered through `fetch`; nothing leaves the test. */
export class FakeGithub {
  login = ME;
  /** `permissions` by repository; `null` leaves the field out. */
  permissions: Record<string, Json | null> = {
    [FOREIGN]: { admin: false, maintain: false, push: false, triage: false, pull: true },
  };
  fullNames: Record<string, string> = {};
  /** The scopes a classic token lists; `null` for any other token. */
  scopes: string | null = "repo";
  pulls: Record<string, FakePull[]> = {};
  /** What the search says there are, when it is not what it gives. */
  pullCount: number | undefined;
  runs: FakeRun[] = [];
  /** Answers that win over everything else, by a piece of the path. */
  overrides: { match: string; status: number; body?: unknown; headers?: Record<string, string> }[] =
    [];
  readonly calls: { method: string; url: string; body: string }[] = [];

  count(part: string): number {
    return this.calls.filter((c) => c.url.includes(part)).length;
  }

  readonly fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? init.body : "";
    this.calls.push({ method: init?.method ?? "GET", url: url.toString(), body });
    const o = this.overrides.find((x) => url.toString().includes(x.match));
    if (o !== undefined) {
      if (o.status === 0) throw new Error("no route to host");
      const text = typeof o.body === "string" ? o.body : JSON.stringify(o.body ?? {});
      const headers = { "x-ratelimit-remaining": "4000", ...o.headers };
      return new Response(text, { status: o.status, headers });
    }
    const answer = this.answer(url, body);
    if (answer === undefined) return new Response("{}", { status: 404 });
    const headers: Record<string, string> = { "x-ratelimit-remaining": "4000" };
    if (this.scopes !== null) headers["x-oauth-scopes"] = this.scopes;
    return new Response(JSON.stringify(answer), { status: 200, headers });
  };

  private answer(url: URL, body: string): unknown {
    if (url.pathname === "/user") return { login: this.login };
    if (url.pathname === "/graphql") return this.search(body);
    const m = /^\/repos\/([^/]+\/[^/]+)(?:\/actions\/runs(?:\/(\d+))?)?$/.exec(url.pathname);
    const full = m?.[1];
    if (full === undefined) return undefined;
    if (m?.[2] !== undefined) {
      const run = this.runs.find((r) => r.id === Number(m[2]) && (r.full ?? FOREIGN) === full);
      return run === undefined ? undefined : this.runJson(run);
    }
    if (url.pathname.endsWith("/runs")) {
      const branch = url.searchParams.get("branch");
      const list = this.runs
        .filter((r) => (r.full ?? FOREIGN) === full)
        .filter((r) => branch === null || r.branch === branch)
        .toSorted((a, b) => b.id - a.id)
        .slice(0, 30);
      return { total_count: list.length, workflow_runs: list.map((r) => this.runJson(r)) };
    }
    const permissions = this.permissions[full];
    if (permissions === undefined) return undefined;
    return {
      full_name: this.fullNames[full] ?? full,
      ...(permissions === null ? {} : { permissions }),
    };
  }

  private search(body: string): unknown {
    const { variables } = JSON.parse(body) as {
      variables: { q: string; first: number; after: string | null };
    };
    const full = /repo:(\S+)/.exec(variables.q)?.[1] ?? "";
    const all = this.pulls[full] ?? [];
    const from = Number(variables.after ?? 0);
    const page = all.slice(from, from + variables.first);
    const end = from + page.length;
    return {
      data: {
        viewer: { login: this.login },
        search: {
          issueCount: this.pullCount ?? all.length,
          pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
          nodes: page.map((p) => ({
            headRefName: p.branch,
            headRefOid: p.sha ?? `sha-${p.branch}`,
            headRepositoryOwner: p.headOwner === null ? null : { login: p.headOwner ?? "Me" },
            state: p.state ?? "OPEN",
            updatedAt: p.updatedAt ?? new Date(T0).toISOString(),
            authorAssociation: p.association ?? "CONTRIBUTOR",
          })),
        },
      },
    };
  }

  private runJson(r: FakeRun): Json {
    const full = r.full ?? FOREIGN;
    const owner = r.headOwner === undefined ? "Me" : r.headOwner;
    return {
      id: r.id,
      name: "Validate",
      display_title: `Run ${String(r.id)}`,
      event: r.event ?? "pull_request_target",
      head_branch: r.branch ?? "main",
      head_sha: r.sha ?? `sha-${r.branch ?? "main"}`,
      head_repository: owner === null ? null : { full_name: `${owner}/x`, owner: { login: owner } },
      actor: { login: "validator[bot]" },
      status: r.status ?? "completed",
      conclusion: r.conclusion === undefined ? "success" : r.conclusion,
      created_at: new Date(r.createdMs ?? T0 - HOUR).toISOString(),
      html_url: `https://github.com/${full}/actions/runs/${String(r.id)}`,
    };
  }
}

export interface StoredRun {
  id: number;
  full?: string;
  event?: string | null;
  branch?: string | null;
  sha?: string;
  /** A row from before `metadata.repo`. */
  old?: boolean;
  url?: string | null;
  metadata?: string;
  conclusion?: string;
  createdMs?: number;
  syncedMs?: number;
}

/** One gateway: its database, its config and the syncable whose memory lives as long as it does. */
export class Bench {
  readonly fixture: ConnectorSyncFixture = createConnectorSyncFixture();
  readonly github = new FakeGithub();
  readonly configDir = mkdtempSync(join(tmpdir(), "nimbus-gha-"));
  cursor: string | null = null;
  /** Every slow-down asked of the shared limiter, in milliseconds. */
  readonly penalties: number[] = [];
  private syncable = createGithubActionsSyncable(ENSURE_MCP);
  private readonly realFetch = globalThis.fetch;

  static async open(config = ""): Promise<Bench> {
    const b = new Bench();
    b.config(config);
    await b.fixture.vault.set("github.pat", "github-stub-pat");
    globalThis.fetch = b.github.fetch as typeof globalThis.fetch;
    setSystemTime(new Date(T0));
    seedGithubRepo(b.context(), FOREIGN);
    return b;
  }

  close(): void {
    globalThis.fetch = this.realFetch;
    setSystemTime();
    resetLayeredConfigsForTests();
    this.fixture.cleanup();
    rmSync(this.configDir, { recursive: true, force: true });
  }

  config(text: string): void {
    writeFileSync(join(this.configDir, "nimbus.toml"), text);
    resetLayeredConfigsForTests();
  }

  /** A new process: the same database and cursor, nothing remembered. */
  restart(): void {
    this.syncable = createGithubActionsSyncable(ENSURE_MCP);
  }

  context(forced = false, configDir: string | undefined = this.configDir): SyncContext {
    const { db, vault, logger } = this.fixture;
    const deps = { vault, db, depth: "full" as const };
    return {
      ...buildSyncCapabilities(
        configDir === undefined ? deps : { ...deps, configDir },
        "github_actions",
      ),
      logger,
      // The real limiter would make a test wait; what a run sends is counted instead.
      rateLimiter: {
        acquire: async () => {},
        penalise: (_provider: string, ms: number) => this.penalties.push(ms),
      },
      depth: "full",
      ...(forced ? { forced } : {}),
    } as unknown as SyncContext;
  }

  async sync(atMs = Date.now(), ctx = this.context()): Promise<SyncResult> {
    setSystemTime(new Date(atMs));
    const res = await this.syncable.sync(ctx, this.cursor);
    this.cursor = res.cursor;
    return res;
  }

  store(r: StoredRun): void {
    const full = r.full ?? FOREIGN;
    const branch = r.branch === undefined ? "theirs" : r.branch;
    const externalId = `${full}#run-${String(r.id)}`;
    const conclusion = r.conclusion ?? "success";
    const meta = {
      runId: r.id,
      event: r.event === undefined ? "pull_request_target" : r.event,
      headBranch: branch,
      headSha: r.sha ?? `old-${String(r.id)}`,
      conclusion,
      ...(r.old === true ? {} : { repo: full, branch, meta_v: 1 }),
    };
    const url =
      r.url === undefined ? `https://github.com/${full}/actions/runs/${String(r.id)}` : r.url;
    this.context().upsertItem({
      service: "github_actions",
      type: "ci_run",
      externalId,
      title: `stored ${String(r.id)}`,
      bodyPreview: "",
      url,
      canonicalUrl: url,
      modifiedAt: r.createdMs ?? T0 - 2 * HOUR,
      authorId: null,
      metadata: meta,
      pinned: false,
      syncedAt: r.syncedMs ?? T0 - 2 * HOUR,
    });
    if (r.metadata !== undefined) {
      this.fixture.db.run("UPDATE item SET metadata = ? WHERE external_id = ?", [
        r.metadata,
        externalId,
      ]);
    }
  }

  /** The stored run numbers, of one repository. */
  stored(full = FOREIGN): number[] {
    const prefix = `${full}#run-`;
    return this.fixture.db
      .query<{ e: string }, []>(
        "SELECT external_id AS e FROM item WHERE service = 'github_actions'",
      )
      .all()
      .flatMap((r) => (r.e.startsWith(prefix) ? [Number(r.e.slice(prefix.length))] : []))
      .toSorted((a, b) => a - b);
  }

  conclusionOf(id: number, full = FOREIGN): string | undefined {
    const row = this.fixture.db
      .query<{ metadata: string }, [string]>("SELECT metadata FROM item WHERE external_id = ?")
      .get(`${full}#run-${String(id)}`);
    return row === null
      ? undefined
      : (JSON.parse(row.metadata) as { conclusion: string }).conclusion;
  }

  hasGraphEntity(id: number, full = FOREIGN): boolean {
    const key = deterministicGraphEntityId("ci_run", `github_actions:${full}#run-${String(id)}`);
    return (
      this.fixture.db.query("SELECT 1 AS one FROM graph_entity WHERE id = ?").get(key) !== null
    );
  }
}
