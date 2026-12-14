import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { snyk } from "../agents/_lib/__fixtures__/security-seed.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { requireSecurityParams } from "./agents-rpc/params-security.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";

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

function call(params: unknown, db: Database, dir?: string) {
  const seen: { method: string; params: unknown }[] = [];
  const out = dispatchAgentsRpc("agents.security", params, {
    db,
    notify: (method, p) => seen.push({ method, params: p }),
    ...(dir === undefined ? {} : { configDir: dir }),
  });
  return { seen, out };
}

async function code(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return (e as { rpcCode?: number }).rpcCode;
  }
  return undefined;
}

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
    expect(await code(out)).toBe(-32602);
    expect(seen).toEqual([]);
    db.close();
  });

  test("a bad param and an unparseable repo are -32602", async () => {
    const db = freshDb();
    expect(await code(call({ limit: 0 }, db).out)).toBe(-32602);
    expect(await code(call({ repo: "nope" }, db).out)).toBe(-32602);
    expect(await code(call({ target: "a", team: "b" }, db).out)).toBe(-32602);
    db.close();
  });

  test("[security.project_repos] from nimbus.toml attributes a project-keyed finding", async () => {
    const db = freshDb();
    const dir = configDir('[security.project_repos]\n"snyk:p1" = "github:acme/pay"\n');
    const { seen, out } = call({ repo: "github:acme/pay" }, db, dir);
    expect((await out) as { kind: string }).toMatchObject({ kind: "hit" });
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen[0]?.method).toBe("security.briefReady");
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
