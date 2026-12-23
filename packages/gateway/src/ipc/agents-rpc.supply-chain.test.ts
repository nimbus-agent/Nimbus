import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { service } from "../agents/_lib/__fixtures__/deps-seed.ts";
import { freshDb } from "../agents/_lib/__fixtures__/security-seed.ts";
import { seedFile, seedSupplyChain } from "../agents/_lib/__fixtures__/supply-chain-seed.ts";
import { transitionHealth } from "../connectors/health.ts";
import { setPaused, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import type { AgentsRpcContext } from "./agents-rpc/_shared.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  FLEET_ELIGIBILITY,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dirs: string[] = [];
const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function open(): Database {
  const db = freshDb();
  dbs.push(db);
  return db;
}

function configDir(toml = '[supply_chain]\nrepos = ["Acme/API", "acme/web"]\n'): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-supply-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

function call(
  params: unknown,
  over: Partial<AgentsRpcContext> = {},
  kind: ClientKind | null = "cli",
) {
  const seen: { method: string; params: unknown }[] = [];
  const out = dispatchAgentsRpc("agents.supplyChain", params, {
    db: open(),
    configDir: configDir(),
    notify: (method, p) => seen.push({ method, params: p }),
    ...(kind === null ? {} : { caller: { clientId: "c1", kind } }),
    ...over,
  });
  return { seen, out };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcCode?: number; message?: string };
    return `${String(err.rpcCode)} ${err.message ?? ""}`;
  }
  return "answered";
}

async function brief(params: unknown, over: Partial<AgentsRpcContext> = {}): Promise<string> {
  const { seen, out } = call(params, over);
  await out;
  for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(10);
  expect(seen.map((s) => s.method)).toEqual(["supplyChain.briefReady"]);
  const [first] = seen;
  if (first === undefined) throw new Error("no notification arrived");
  return (first.params as { brief: string }).brief;
}

describe("who agents.supplyChain serves", () => {
  const others = ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown", null] as const;
  test.each(others)("a %p caller is refused before any work", async (kind) => {
    const { seen, out } = call({ target: "acme/api" }, {}, kind);
    expect(await refusal(out)).toContain("-32000 ERR_AGENT_FORBIDDEN_CLIENT");
    expect(seen).toEqual([]);
  });

  test("the desktop is served; LAN, the external surfaces and the fleet are not", async () => {
    await call({ target: "acme/api" }, {}, "ui").out;
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.supplyChain", { peerId: "p", writeAllowed }),
      ).toThrow(/not callable over LAN/);
    }
    expect(resolveExternalAgentMethod("supplyChain")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("supplyChain");
    expect(FLEET_ELIGIBILITY["agents.supplyChain"]).toBe("deferred");
  });
});

describe("what it is asked", () => {
  test.each([
    [{}, "needs a target"],
    [undefined, "needs a target"],
    [{ target: "a", repo: "b" }, "does not accept 'repo'"],
    [{ target: 5 }, "target"],
    [{ target: "x".repeat(257) }, "target"],
    [{ target: "acme/other" }, "Listed: acme/api, acme/web"],
  ])("%j is refused", async (params, message) => {
    const said = await refusal(call(params).out);
    expect(said).toStartWith("-32602");
    expect(said).toContain(message);
  });

  test("nothing listed, a mistake in the section and no configuration are each said", async () => {
    const said = (toml: string) =>
      refusal(call({ target: "a/b" }, { configDir: configDir(toml) }).out);
    expect(await said("")).toContain("no repository is listed");
    expect(await said("[supply_chain]\nrepos = 5\n")).toMatch(/^-32602 .*repos/);
    const { out } = call({ target: "a/b" }, { configDir: undefined as never });
    expect(await refusal(out)).toContain("no configuration");
  });

  test("a service: its listed repositories, not its others", async () => {
    const db = open();
    service(db, "pay", ["github:acme/api", "github:acme/unlisted", "github:acme/web"]);
    const text = await brief({ target: "Pay" }, { db });
    expect(text).toContain("# Supply chain · acme/api, acme/web");
  });

  test("a service with six listed repositories: five are read, the sixth is named", async () => {
    const db = open();
    const repos = Array.from({ length: 6 }, (_, i) => `acme/r${String(i)}`);
    service(
      db,
      "big",
      repos.map((r) => `github:${r}`),
    );
    const dir = configDir(`[supply_chain]\nrepos = ${JSON.stringify(repos)}\n`);
    const text = await brief({ target: "big" }, { db, configDir: dir });
    expect(text).toContain("acme/r3, acme/r4\n");
    expect(text).toContain("Not covered: acme/r5.");
  });

  test("a file is looked up by its digest after the last wait, so a sync cannot swap it", async () => {
    const db = open();
    const digest = "b".repeat(64);
    seedSupplyChain(db, { files: [seedFile("a.tgz", { sha256: digest })] });
    const githubHost = async () => {
      seedSupplyChain(db, { tag: "v2", files: [seedFile("a.tgz", { sha256: "c".repeat(64) })] });
      return "dotcom" as const;
    };
    const { out } = call({ target: `sha256:${digest}` }, { db, githubHost });
    expect(await refusal(out)).toContain("is not a listed repository");
  });
});

describe("what it answers", () => {
  test("a synthesis runner is never called, even one it is handed", async () => {
    const db = open();
    seedSupplyChain(db, { files: [seedFile("a.tgz")] });
    let asked = 0;
    const run = () => {
      asked += 1;
      return Promise.reject(new Error("a model was asked"));
    };
    const over = { db, runner: { run } };
    expect(await brief({ target: "acme/api" }, over)).toContain("- no attestation: a.tgz");
    expect(asked).toBe(0);
  });

  test("why nothing new comes in stands above the summary", async () => {
    const target = "acme/api";
    const host = (kind: "enterprise" | "unreadable") => ({ githubHost: async () => kind });
    expect(await brief({ target }, host("enterprise"))).toContain("Only github.com is read");
    expect(await brief({ target }, host("unreadable"))).toContain("cannot be read");
    const db = open();
    expect(await brief({ target }, { db })).toContain("a gateway restart");
    upsertSchedulerRegistration(db, "supply_chain", 86_400_000, Date.now(), false);
    const after = async (event: Parameters<typeof transitionHealth>[2]) => {
      transitionHealth(db, "supply_chain", event);
      return brief({ target }, { db });
    };
    const soon = new Date(Date.now() + 60_000);
    expect(await after({ type: "rate_limited", retryAfter: soon })).toContain("asked for a wait");
    expect(await after({ type: "persistent_error", error: "x `y`" })).toContain("read failed: x y");
    expect(await after({ type: "unauthenticated" })).toContain("GitHub refused the stored token");
    expect(await after({ type: "paused" })).toContain("The daily read is paused.");
    expect(await after({ type: "paused", reason: "r1" })).toContain("The daily read is paused: r1");
    setPaused(db, "supply_chain", true);
    expect(await after({ type: "sync_success" })).toContain("The daily read is paused.");
    setPaused(db, "supply_chain", false);
    expect(await after({ type: "not_configured" })).toContain("No GitHub token is stored");
  });
});
