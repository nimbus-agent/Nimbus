import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SynthesisRunner } from "../agents/_lib/synthesis-llm.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchAgentsRpc } from "./agents-rpc.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-excellence-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

function freshDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

const DECLARED = '[metrics.dora.checkout]\nrepos = ["github:acme/checkout"]\n';

function call(params: unknown, toml = DECLARED) {
  const seen: { method: string; params: unknown }[] = [];
  const ctx = {
    db: freshDb(),
    notify: (method: string, p: unknown) => seen.push({ method, params: p }),
    configDir: configDir(toml),
  };
  return { seen, out: dispatchAgentsRpc("agents.excellence", params, ctx) };
}

describe("dispatchAgentsRpc — agents.excellence", () => {
  test("an empty payload reads every declared service and emits excellence.briefReady", async () => {
    const { seen, out } = call({});
    expect((await out).kind).toBe("hit");
    for (let i = 0; i < 50 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen[0]?.method).toBe("excellence.briefReady");
    const brief = seen[0]?.params as { brief: string };
    expect(brief.brief).toContain("# Excellence · all declared services");
    expect(brief.brief).toContain("- checkout");
    expect(brief.brief).not.toContain("no declared service is in scope");
  });

  test("refuses service and team together", async () => {
    await expect(call({ service: "checkout", team: "@acme" }).out).rejects.toThrow(/not both/);
  });

  test("refuses a windowDays outside 1..90 or not an integer", async () => {
    for (const windowDays of [0, 91, 1.5, "30"]) {
      await expect(call({ windowDays }).out).rejects.toThrow(
        /windowDays must be an integer 1\.\.90/,
      );
    }
  });

  test("refuses a service that is not declared, before any brief starts (-32602)", async () => {
    const { seen, out } = call({ service: "payments" });
    await expect(out).rejects.toMatchObject({ rpcCode: -32602 });
    await expect(call({ service: "payments" }).out).rejects.toThrow(/not a declared service/);
    expect(seen).toEqual([]);
  });

  test("a declared service matches case-insensitively", async () => {
    expect((await call({ service: "CHECKOUT" }).out).kind).toBe("hit");
  });

  test("with no config directory nothing is declared, and the brief says so", async () => {
    const seen: { method: string; params: unknown }[] = [];
    const ctx = {
      db: freshDb(),
      notify: (method: string, p: unknown) => seen.push({ method, params: p }),
    };
    expect((await dispatchAgentsRpc("agents.excellence", {}, ctx)).kind).toBe("hit");
    for (let i = 0; i < 50 && seen.length === 0; i++) await Bun.sleep(10);
    expect(seen[0]?.method).toBe("excellence.briefReady");
    expect((seen[0]?.params as { brief: string } | undefined)?.brief).toContain(
      "No services in scope",
    );
  });

  test("a synthesis runner is handed to the brief; when it has no provider the deterministic brief stands", async () => {
    const seen: { method: string; params: unknown }[] = [];
    let asked = 0;
    const runner: SynthesisRunner = {
      run: async () => {
        asked += 1;
        return { ok: false, reason: "no_eligible_provider" };
      },
    };
    const ctx = {
      db: freshDb(),
      notify: (method: string, p: unknown) => seen.push({ method, params: p }),
      configDir: configDir(DECLARED),
      runner,
    };
    expect((await dispatchAgentsRpc("agents.excellence", {}, ctx)).kind).toBe("hit");
    for (let i = 0; i < 50 && seen.length === 0; i++) await Bun.sleep(10);
    expect(asked).toBe(1);
    expect(seen[0]?.method).toBe("excellence.briefReady");
    expect((seen[0]?.params as { brief: string } | undefined)?.brief).toContain("- checkout");
  });
});
