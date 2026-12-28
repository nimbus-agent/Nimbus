// `agents.depsUpdate` (Phase 12 slice 7, U10): who it serves, its params, the `--service` refusal, how the upstream
// mode is chosen (demo, `--offline`, an unbound slot, live), its registrations, and acceptance criterion 5 end to end
// through the IPC dispatcher and the REAL deps-read executor (real audit chain and egress ledger, a fake connector).
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  bump,
  ciRun,
  codeImport,
  DAY,
  finding,
  freshDb,
  incident,
  linkRoot,
  NOW,
  pr,
  service,
} from "../agents/_lib/__fixtures__/deps-seed.ts";
import { listCatalogAgents } from "../catalog/agent-catalog.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { buildDepsReadHandle } from "../engine/deps-read-executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createDepsReadExecutorSlot } from "../platform/deps-read-executor-slot.ts";
import { createMockVault } from "../vault/mock.ts";
import type { AgentsRpcContext } from "./agents-rpc/_shared.ts";
import { requireDepsUpdateParams } from "./agents-rpc/params-deps.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  FLEET_ELIGIBILITY,
  resolveExternalAgentMethod,
  resolveFleetAgentMethod,
} from "./agents-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

type Seen = { method: string; params: unknown }[];
type Ready = {
  brief: string;
  findings: {
    kind: string;
    upstreamMode: string;
    prs: { bumps: { upstream: { kind: string } }[] }[];
  };
};

function seed(db: Database): void {
  service(db, "pay", ["github:acme/pay"]);
  linkRoot(db, "/src/pay", "github:acme/pay");
  codeImport(db, "/src/pay", "src/checkout.ts", ["lodash"]);
  finding(db, { id: "1", version: "4.17.20", fix: "4.17.21" });
  pr(db, { id: "open", number: 42, headSha: "abc", title: "Bump lodash from 4.17.20 to 4.17.21" });
  ciRun(db, { id: "c1", headSha: "abc", conclusion: "success" });
  pr(db, {
    id: "past",
    number: 7,
    state: "merged",
    mergedAt: NOW - 30 * DAY,
    title: "Bump lodash from 4.17.19 to 4.17.20",
    bumps: [bump({ from: "4.17.19", to: "4.17.20" })],
  });
  incident(db, "pay", NOW - 29 * DAY, "checkout outage");
}

function call(
  db: Database,
  params: unknown,
  over: Partial<AgentsRpcContext> = {},
  kind: ClientKind = "cli",
): { seen: Seen; out: Promise<unknown> } {
  const seen: Seen = [];
  const out = dispatchAgentsRpc("agents.depsUpdate", params, {
    db,
    notify: (method, p) => seen.push({ method, params: p }),
    caller: { clientId: "c1", kind },
    ...over,
  });
  return { seen, out };
}

async function ready(seen: Seen): Promise<Ready> {
  for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(10);
  expect(seen[0]?.method).toBe("depsUpdate.briefReady");
  return seen[0]?.params as Ready;
}

async function refusal(p: Promise<unknown>): Promise<{ code?: number; message?: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { rpcCode?: number; message?: string };
    return {
      ...(err.rpcCode === undefined ? {} : { code: err.rpcCode }),
      ...(err.message === undefined ? {} : { message: err.message }),
    };
  }
  return {};
}

/** A bound slot over the real executor; `dispatch` is the fake GitHub connector. */
function boundSlot(db: Database, dispatch: (a: PlannedAction) => Promise<unknown>) {
  const slot = createDepsReadExecutorSlot();
  slot.bind(
    buildDepsReadHandle({
      localIndex: new LocalIndex(db),
      egressSink: makeEgressSink(db),
      dispatcher: { dispatch },
      vault: createMockVault(),
    }),
  );
  return slot;
}

const egressRows = (db: Database) =>
  db.query("SELECT method, destination FROM egress_ledger ORDER BY id").all();

describe("agents.depsUpdate serves only the owner's cli and ui connections", () => {
  for (const kind of ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const) {
    test(`a ${kind} caller is refused before any work or notification`, async () => {
      const db = freshDb();
      const { seen, out } = call(db, {}, {}, kind);
      const r = await refusal(out);
      expect(r.code).toBe(-32000);
      expect(r.message).toContain("ERR_AGENT_FORBIDDEN_CLIENT");
      await Bun.sleep(30);
      expect(seen).toEqual([]);
      db.close();
    });
  }

  test("a call with no caller is refused; ui is served like cli", async () => {
    const db = freshDb();
    const none = dispatchAgentsRpc("agents.depsUpdate", {}, { db, notify: () => {} });
    expect((await refusal(none)).code).toBe(-32000);
    const { seen, out } = call(db, {}, {}, "ui");
    await out;
    expect((await ready(seen)).findings.kind).toBe("deps_update");
    db.close();
  });
});

describe("requireDepsUpdateParams", () => {
  test("every field is optional; offline defaults to false; strings are trimmed", () => {
    expect(requireDepsUpdateParams(undefined)).toEqual({ offline: false });
    expect(requireDepsUpdateParams({ pkg: " lodash ", service: "pay", offline: true })).toEqual({
      pkg: "lodash",
      service: "pay",
      offline: true,
    });
  });

  test("unknown keys, wrong types and out-of-range strings are -32602", () => {
    for (const bad of [
      { repo: "x" },
      { pkg: "" },
      { pkg: "x".repeat(215) },
      { pkg: 3 },
      { service: "  " },
      { offline: "yes" },
      [],
      "lodash",
    ]) {
      expect(() => requireDepsUpdateParams(bad)).toThrow();
      try {
        requireDepsUpdateParams(bad);
      } catch (e) {
        expect((e as { rpcCode?: number }).rpcCode).toBe(-32602);
      }
    }
    expect(requireDepsUpdateParams({ pkg: "x".repeat(214) }).pkg).toHaveLength(214);
  });
});

describe("agents.depsUpdate --service", () => {
  test("an unknown service is -32602 before the brief starts", async () => {
    const db = freshDb();
    seed(db);
    const { seen, out } = call(db, { service: "nope" });
    const r = await refusal(out);
    expect(r.code).toBe(-32602);
    expect(r.message).toContain("unknown service 'nope'");
    await Bun.sleep(30);
    expect(seen).toEqual([]);
    db.close();
  });

  test("a known service runs", async () => {
    const db = freshDb();
    seed(db);
    const { seen, out } = call(db, { service: "pay", offline: true });
    await out;
    expect((await ready(seen)).findings.prs).toHaveLength(1);
    db.close();
  });
});

describe("the upstream mode", () => {
  const never = async (): Promise<unknown> => {
    throw new Error("no call expected");
  };

  test("a demo gateway reads nothing upstream, even with a bound slot and no --offline", async () => {
    const db = freshDb();
    seed(db);
    const { seen, out } = call(db, {}, { demo: true, depsRead: boundSlot(db, never) });
    await out;
    expect((await ready(seen)).findings.upstreamMode).toBe("demo");
    expect(egressRows(db)).toEqual([]);
    db.close();
  });

  test("--offline beats a bound slot", async () => {
    const db = freshDb();
    seed(db);
    const { seen, out } = call(db, { offline: true }, { depsRead: boundSlot(db, never) });
    await out;
    expect((await ready(seen)).findings.upstreamMode).toBe("offline");
    expect(egressRows(db)).toEqual([]);
    db.close();
  });

  test("an absent or unbound slot is 'unavailable', with no call", async () => {
    const db = freshDb();
    seed(db);
    for (const over of [{}, { depsRead: createDepsReadExecutorSlot() }]) {
      const { seen, out } = call(db, {}, over);
      await out;
      expect((await ready(seen)).findings.upstreamMode).toBe("unavailable");
    }
    expect(egressRows(db)).toEqual([]);
    db.close();
  });

  test("the owner's own indexed repository is never searched", async () => {
    const db = freshDb();
    seed(db);
    // A bot PR whose bump claims its source is the owner's own repository.
    pr(db, {
      id: "self",
      number: 43,
      repo: "acme/pay",
      bumps: [bump({ package: "pay-lib", source_repo_url: "https://github.com/acme/pay" })],
    });
    const calls: PlannedAction[] = [];
    const { seen, out } = call(
      db,
      { pkg: "pay-lib" },
      {
        depsRead: boundSlot(db, async (a) => {
          calls.push(a);
          return { total_count: 0, incomplete_results: false, items: [] };
        }),
      },
    );
    await out;
    const r = await ready(seen);
    expect(r.findings.prs[0]?.bumps[0]?.upstream.kind).toBe("gap");
    expect(calls).toEqual([]);
    expect(egressRows(db)).toEqual([]);
    db.close();
  });
});

describe("acceptance criterion 5", () => {
  test("one seeded Dependabot PR: files, fix, incident, CI and upstream issues; one egress row; under 15 s", async () => {
    const db = freshDb();
    seed(db);
    const calls: PlannedAction[] = [];
    const started = performance.now();
    const { seen, out } = call(
      db,
      {},
      {
        depsRead: boundSlot(db, async (a) => {
          calls.push(a);
          return {
            total_count: 3,
            incomplete_results: false,
            items: [
              {
                number: 901,
                title: "TypeError after 4.17.21",
                state: "open",
                updated_at: "2026-12-01T00:00:00Z",
              },
            ],
          };
        }),
      },
    );
    await out;
    const r = await ready(seen);
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(r.findings.upstreamMode).toBe("live");
    // The importing file, what the bump fixes, the incident after the past bump, CI, the upstream issue.
    expect(r.brief).toContain("src/checkout.ts");
    expect(r.brief).toContain("CVE-2026-1");
    expect(r.brief).toContain("checkout outage");
    expect(r.brief).toMatch(/CI[^\n]*success/i);
    expect(r.brief).toContain("TypeError after 4.17.21");
    expect(r.brief).toContain("https://github.com/lodash/lodash/issues/901");
    expect(calls.map((a) => [a.type, a.payload?.["mcpToolId"]])).toEqual([
      ["github.deps.read", "github_github_issue_search"],
    ]);
    expect(egressRows(db)).toEqual([{ method: "github.deps.read", destination: "github" }]);
    db.close();
  });

  test("the same brief --offline writes no egress row and says the search was skipped", async () => {
    const db = freshDb();
    seed(db);
    const { seen, out } = call(
      db,
      { offline: true },
      {
        depsRead: boundSlot(db, async () => {
          throw new Error("no call expected");
        }),
      },
    );
    await out;
    const r = await ready(seen);
    expect(r.brief).toContain("--offline");
    expect(egressRows(db)).toEqual([]);
    db.close();
  });
});

describe("agents.depsUpdate registrations", () => {
  test("not external, not fleet-eligible, and in the catalog", () => {
    expect(EXTERNAL_AGENT_NAMES).not.toContain("depsUpdate");
    expect(resolveExternalAgentMethod("depsUpdate")).toBeNull();
    expect(FLEET_ELIGIBILITY["agents.depsUpdate"]).toBe("excluded_side_effects");
    expect(resolveFleetAgentMethod("depsUpdate")).toBeNull();
    expect(
      listCatalogAgents()
        .find((a) => a.method === "agents.depsUpdate")
        ?.params.map((p) => p.name),
    ).toEqual(["pkg", "service", "offline"]);
  });
});
