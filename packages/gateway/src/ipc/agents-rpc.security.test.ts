import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DAY, NOW, snyk } from "../agents/_lib/__fixtures__/security-seed.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { requireSecurityParams } from "./agents-rpc/params-security.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-security-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

function call(params: unknown, db: Database, dir?: string, kind: ClientKind = "cli") {
  const seen: { method: string; params: unknown }[] = [];
  const out = dispatchAgentsRpc("agents.security", params, {
    db,
    notify: (method, p) => seen.push({ method, params: p }),
    caller: { clientId: "c1", kind },
    ...(dir === undefined ? {} : { configDir: dir }),
  });
  return { seen, out };
}

async function refusal(
  p: Promise<unknown>,
): Promise<{ code?: number | undefined; message?: string | undefined }> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcCode?: number; message?: string };
    return { code: err.rpcCode, message: err.message };
  }
  return {};
}

async function brief(seen: { method: string; params: unknown }[]) {
  for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
  return seen[0]?.params as {
    findings: { top: { repoUrn: string | null }[]; unattributed: { count: number } };
  };
}

/** A Snyk finding that names only its project (`snyk:p1`): no repository URL anywhere. */
function projectOnlyFinding(db: Database): void {
  upsertIndexedItem(db, {
    service: "snyk",
    type: "vulnerability",
    externalId: "p1-1",
    title: "vuln in p1",
    modifiedAt: NOW - DAY,
    syncedAt: NOW - DAY,
    metadata: {
      severity: "High",
      advisory_ids: ["CVE-2024-9"],
      affected_package: "lodash",
      ecosystem: "npm",
      project_id: "p1",
    },
  });
}

describe("agents.security serves only the owner's cli and ui connections", () => {
  for (const kind of ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const) {
    test(`a ${kind} caller is refused before any work or notification`, async () => {
      const db = freshDb();
      const { seen, out } = call({}, db, undefined, kind);
      const r = await refusal(out);
      expect(r.code).toBe(-32000);
      expect(r.message).toContain("ERR_AGENT_FORBIDDEN_CLIENT");
      await Bun.sleep(30);
      expect(seen).toEqual([]);
      db.close();
    });
  }

  test("a call with no caller at all is refused", async () => {
    const db = freshDb();
    const out = dispatchAgentsRpc("agents.security", {}, { db, notify: () => {} });
    expect((await refusal(out)).code).toBe(-32000);
    db.close();
  });

  test("ui is served like cli", async () => {
    const db = freshDb();
    projectOnlyFinding(db);
    const answers: unknown[] = [];
    for (const kind of ["cli", "ui"] as const) {
      const { seen, out } = call({}, db, undefined, kind);
      await out;
      const { top, unattributed } = (await brief(seen)).findings;
      answers.push({ top, unattributed });
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[1]).toMatchObject({ unattributed: { count: 1 } });
    db.close();
  });
});

describe("requireSecurityParams", () => {
  test("every field is optional; no params is the whole index", () => {
    expect(requireSecurityParams(undefined)).toEqual({});
    expect(requireSecurityParams({})).toEqual({});
    expect(
      requireSecurityParams({
        target: " pay ",
        minSeverity: "high",
        limit: 100,
        includeSuppressed: true,
      }),
    ).toEqual({ target: "pay", minSeverity: "high", limit: 100, includeSuppressed: true });
    expect(requireSecurityParams({ service: "a", repo: "b", team: "c" })).toEqual({
      service: "a",
      repo: "b",
      team: "c",
    });
  });

  test("strings are bounded to 256 characters", () => {
    for (const k of ["target", "service", "repo", "team"]) {
      expect(requireSecurityParams({ [k]: "x".repeat(256) })).toBeDefined();
      expect(() => requireSecurityParams({ [k]: "x".repeat(257) })).toThrow(/256/);
      expect(() => requireSecurityParams({ [k]: " " })).toThrow();
    }
  });

  test("severity, limit and includeSuppressed are validated; unknown keys and non-objects refused", () => {
    expect(() => requireSecurityParams({ minSeverity: "urgent" })).toThrow(/minSeverity/);
    for (const limit of [0, 101, 1.5, "5"]) {
      expect(() => requireSecurityParams({ limit })).toThrow(/limit/);
    }
    expect(() => requireSecurityParams({ includeSuppressed: "yes" })).toThrow(/boolean/);
    expect(() => requireSecurityParams({ nope: 1 })).toThrow(/does not accept 'nope'/);
    expect(() => requireSecurityParams([])).toThrow(/object payload/);
  });
});

describe("dispatchAgentsRpc agents.security", () => {
  test("a valid call returns a sessionId and later notifies security.briefReady", async () => {
    const db = freshDb();
    snyk(db, { id: "1" });
    const { seen, out } = call({}, db);
    const hit = (await out) as { kind: string; value: { sessionId: string } };
    expect(hit.kind).toBe("hit");
    expect(hit.value.sessionId).toMatch(/^security/);
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen.map((s) => s.method)).toEqual(["security.briefReady"]);
    db.close();
  });

  test("an unknown service is -32602 before any notification, and names the connector hint", async () => {
    const db = freshDb();
    const { seen, out } = call({ service: "snyk" }, db);
    const r = await refusal(out);
    expect(r.code).toBe(-32602);
    expect(r.message).toContain("unknown service 'snyk'");
    expect(r.message).toContain("`snyk` is a connector");
    expect(r.message).toContain("nimbus security scan --service snyk");
    expect(seen).toEqual([]);
    db.close();
  });

  test("a bad param and an unparseable repo are -32602", async () => {
    const db = freshDb();
    expect((await refusal(call({ limit: 0 }, db).out)).code).toBe(-32602);
    expect((await refusal(call({ repo: "nope" }, db).out)).code).toBe(-32602);
    const both = await refusal(call({ target: "a", team: "b" }, db).out);
    expect(both.code).toBe(-32602);
    expect(both.message).toContain("at most one of");
    db.close();
  });

  test("[security.project_repos] from nimbus.toml attributes a project-keyed finding to the mapped repo", async () => {
    const db = freshDb();
    projectOnlyFinding(db);
    const dir = configDir('[security.project_repos]\n"snyk:p1" = "github:acme/pay"\n');
    const mapped = call({ repo: "github:acme/pay" }, db, dir);
    expect(((await mapped.out) as { kind: string }).kind).toBe("hit");
    const b = await brief(mapped.seen);
    expect(b.findings.top.map((t) => t.repoUrn)).toEqual(["github:acme/pay"]);
    expect(b.findings.unattributed.count).toBe(0);

    // Without the config the same finding has no repository: not in the repo's list, but counted.
    const bare = call({ repo: "github:acme/pay" }, db);
    await bare.out;
    const u = await brief(bare.seen);
    expect(u.findings.top).toEqual([]);
    expect(u.findings.unattributed.count).toBe(1);
    db.close();
  });
});

describe("agents.security is not external", () => {
  test("it is excluded from every external surface and the external count stays thirteen", () => {
    expect(EXTERNAL_AGENT_NAMES).toHaveLength(13);
    expect(EXTERNAL_AGENT_NAMES).not.toContain("security");
    expect(resolveExternalAgentMethod("security")).toBeNull();
  });
});
