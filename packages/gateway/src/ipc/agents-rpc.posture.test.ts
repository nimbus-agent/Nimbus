import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { trivyMisconfig, wiz } from "../agents/_lib/__fixtures__/posture-seed.ts";
import { freshDb } from "../agents/_lib/__fixtures__/security-seed.ts";
import { LOCAL_ONLY_SYNTHESIS_METHODS } from "../agents/_lib/agent-synthesis-runner.ts";
import type { PostureBrief } from "../agents/_lib/posture-types.ts";
import { requirePostureParams } from "./agents-rpc/params-posture.ts";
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

function configDir(toml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-posture-"));
  dirs.push(dir);
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return dir;
}

type Seen = { method: string; params: unknown };

function call(params: unknown, db: Database, dir?: string, kind: ClientKind | null = "cli") {
  const seen: Seen[] = [];
  const out = dispatchAgentsRpc("agents.posture", params, {
    db,
    notify: (method, p) => seen.push({ method, params: p }),
    ...(kind === null ? {} : { caller: { clientId: "c1", kind } }),
    ...(dir === undefined ? {} : { configDir: dir }),
  });
  return { seen, out };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcCode?: number; message?: string };
    return `${String(err.rpcCode)} ${String(err.message)}`;
  }
  return "served";
}

async function findings({ seen, out }: ReturnType<typeof call>): Promise<PostureBrief> {
  await out;
  for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
  const first = seen[0];
  if (first === undefined) throw new Error("no notification arrived");
  expect(first.method).toBe("posture.briefReady");
  return (first.params as { findings: PostureBrief }).findings;
}

describe("the model step", () => {
  test("the runner it is handed gets the brief, and one that fails leaves the brief as it was", async () => {
    const seen: Seen[] = [];
    const asked: string[] = [];
    await dispatchAgentsRpc(
      "agents.posture",
      {},
      {
        db: open(),
        notify: (method, p) => seen.push({ method, params: p }),
        caller: { clientId: "c1", kind: "cli" },
        runner: {
          run: (prompt) => {
            asked.push(prompt);
            return Promise.reject(new Error("no local model"));
          },
        },
      },
    );
    for (let i = 0; i < 200 && seen.length === 0; i++) await Bun.sleep(10);
    expect(asked.join("")).toContain("# Posture");
    expect(seen).toMatchObject([
      { method: "posture.briefReady", params: { brief: expect.stringContaining("## Summary") } },
    ]);
  });
});

describe("agents.posture serves only the owner's cli and ui connections", () => {
  for (const kind of ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const) {
    test(`a ${kind} caller is refused, with no notification`, async () => {
      const { seen, out } = call({}, open(), undefined, kind);
      expect(await refusal(out)).toStartWith("-32000 ERR_AGENT_FORBIDDEN_CLIENT");
      await Bun.sleep(30);
      expect(seen).toEqual([]);
    });
  }

  test("a call with no caller is refused; ui is served", async () => {
    expect(await refusal(call({}, open(), undefined, null).out)).toStartWith("-32000");
    expect((await findings(call({}, open(), undefined, "ui"))).kind).toBe("posture");
  });

  test("it is on no external surface, not over LAN, not in a fleet, and never on a remote model", () => {
    expect(EXTERNAL_AGENT_NAMES).not.toContain("posture");
    expect(resolveExternalAgentMethod("posture")).toBeNull();
    expect(FLEET_ELIGIBILITY["agents.posture"]).toBe("deferred");
    expect(LOCAL_ONLY_SYNTHESIS_METHODS.has("agents.posture")).toBe(true);
    for (const writeAllowed of [true, false]) {
      expect(() => checkLanMethodAllowed("agents.posture", { peerId: "p", writeAllowed })).toThrow(
        /not callable over LAN/,
      );
    }
  });
});

describe("params", () => {
  test("every field is optional", () => {
    expect(requirePostureParams(undefined)).toEqual({});
    expect(requirePostureParams({ target: " a ", minSeverity: "low", limit: 100 })).toEqual({
      target: "a",
      minSeverity: "low",
      limit: 100,
    });
  });

  test.each([
    [{ repo: "x" }],
    [{ target: 7 }],
    [{ target: "x".repeat(257) }],
    [{ minSeverity: "urgent" }],
    [{ limit: 0 }],
    [{ limit: 101 }],
    [{ limit: 1.5 }],
    [{ limit: "5" }],
    [[]],
  ])("%j is refused", (params) => {
    expect(() => requirePostureParams(params)).toThrow();
  });
});

describe("the target and the configuration", () => {
  test("an unknown target is refused before any brief", async () => {
    const { seen, out } = call({ target: "nope" }, open());
    expect(await refusal(out)).toStartWith("-32602 agents.posture: 'nope' is not a declared");
    expect(seen).toEqual([]);
  });

  test("a bad entry in any declared target refuses the call and names it", async () => {
    const dir = configDir('[posture.target.a]\nrepos = ["infra"]\n');
    expect(await refusal(call({}, open(), dir).out)).toContain("[posture.target.a] repos: 'infra'");
  });

  test("the target, the services and Trivy's switch are read from nimbus.toml", async () => {
    const db = open();
    wiz(db, "1", { resource_service: "pay" });
    trivyMisconfig(db, "m", "github:acme/infra");
    const dir = configDir(`
[posture.target.prod]
accounts = ["aws-prod"]
repos = ["github:acme/infra"]
[ci.service.pay]
repos = ["github:acme/pay"]
[ci.service.web]
repos = ["github:acme/web"]
depends_on = ["pay"]
`);
    const b = await findings(call({ target: "prod" }, db, dir));
    expect(b.top.find((l) => l.id === "wiz:1")?.blastRadius.why).toBe("1 dependent service");
    expect(b.top.some((l) => l.id === "trivy:m")).toBe(true);
    expect(b.coverage.sources.find((s) => s.source === "trivy")?.state).toBe("off");
  });

  test("a malformed service block does not stop the brief", async () => {
    const db = open();
    wiz(db, "1", { resource_service: "pay" });
    const b = await findings(call({}, db, configDir("[ci.service.pay]\nnope = 1\n")));
    expect(b.top[0]?.blastRadius.why).toContain("cannot be read");
  });

  test("two accounts of one name are counted from the index", async () => {
    const db = open();
    wiz(db, "1");
    wiz(db, "2", { account_id: "9" });
    const b = await findings(call({ target: "aws-prod" }, db));
    expect(b.gaps.some((g) => g.detail.startsWith("2 cloud accounts have this name"))).toBe(true);
  });
});
