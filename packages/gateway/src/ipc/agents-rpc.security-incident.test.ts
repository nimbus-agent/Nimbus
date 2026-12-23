import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { incident as recordFor } from "../agents/_lib/__fixtures__/deps-seed.ts";
import { freshDb } from "../agents/_lib/__fixtures__/security-seed.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import type { AgentsRpcContext } from "./agents-rpc/_shared.ts";
import {
  dispatchAgentsRpc,
  EXTERNAL_AGENT_NAMES,
  FLEET_ELIGIBILITY,
  resolveExternalAgentMethod,
} from "./agents-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

let db: Database;
let dir: string;
beforeEach(() => {
  db = freshDb();
  dir = mkdtempSync(join(tmpdir(), "nimbus-secincident-"));
  upsertIndexedItem(db, {
    service: "pagerduty",
    type: "incident",
    externalId: "P1",
    title: "Strange logins",
    modifiedAt: Date.now(),
    syncedAt: Date.now(),
    metadata: { pagerduty_service_id: "PSVC" },
  });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function call(
  params: unknown,
  over: Partial<AgentsRpcContext> = {},
  kind: ClientKind | null = "cli",
) {
  const seen: { method: string; params: unknown }[] = [];
  const out = dispatchAgentsRpc("agents.securityIncident", params, {
    db,
    configDir: dir,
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

async function brief(over: Partial<AgentsRpcContext> = {}): Promise<string> {
  const { seen, out } = call({ id: "P1" }, over);
  await out;
  for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(10);
  expect(seen.map((s) => s.method)).toEqual(["securityIncident.briefReady"]);
  const [first] = seen;
  if (first === undefined) throw new Error("no notification arrived");
  return (first.params as { brief: string }).brief;
}

test("the runner it is handed gets the brief, and one that fails leaves the brief as it was", async () => {
  const asked: string[] = [];
  const text = await brief({
    runner: {
      run: (prompt) => {
        asked.push(prompt);
        return Promise.reject(new Error("no local model"));
      },
    },
  });
  expect(asked.join("")).toContain("## Summary");
  expect(text).toContain("## Summary");
});

describe("who agents.securityIncident serves", () => {
  const others = ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown", null] as const;
  test.each(others)("a %p caller is refused before any work", async (kind) => {
    const { seen, out } = call({ id: "nope" }, {}, kind);
    expect(await refusal(out)).toContain("-32000 ERR_AGENT_FORBIDDEN_CLIENT");
    expect(seen).toEqual([]);
  });

  test("the desktop is served; LAN, the external surfaces and the fleet are not", async () => {
    await call({ id: "P1" }, {}, "ui").out;
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("agents.securityIncident", { peerId: "p", writeAllowed }),
      ).toThrow(/not callable over LAN/);
    }
    expect(resolveExternalAgentMethod("securityIncident")).toBeNull();
    expect(EXTERNAL_AGENT_NAMES).not.toContain("securityIncident");
    expect(FLEET_ELIGIBILITY["agents.securityIncident"]).toBe("deferred");
  });
});

test.each<[unknown, string]>([
  [undefined, ""],
  [{}, "id must be"],
  [{ id: " " }, "id must be"],
  [{ id: 5 }, "id must be"],
  [{ id: "x".repeat(257) }, "id must be"],
  [{ id: "P1", since: "7d" }, "does not accept 'since'"],
  [{ id: "P1", sinceMs: 1 }, "1 hour to 90 days"],
  [{ id: "P1", sinceMs: 91 * 86_400_000 }, "1 hour to 90 days"],
  [{ id: "P1", sinceMs: "1" }, "1 hour to 90 days"],
  [{ id: "P1", sinceMs: 3_600_000.5 }, "1 hour to 90 days"],
  [{ id: "P2" }, "no incident 'P2' is in the index"],
])("%j is refused", async (params, message) => {
  const said = await refusal(call(params).out);
  expect(said).toStartWith("-32602");
  expect(said).toContain(message);
});

test("no model is given it, even when one is there", async () => {
  let prompted = 0;
  const run = async () => {
    prompted += 1;
    return { ok: true as const, markdown: "# reworded", model: "local", remote: false };
  };
  expect(await brief({ runner: { run } })).toContain("## Summary");
  expect(prompted).toBe(0);
});

describe("what the owner's own files add", () => {
  const toml = (text: string) => writeFileSync(join(dir, "nimbus.toml"), text, "utf8");

  test("the declared services and the matching runbooks", async () => {
    toml('[ci.service.pay]\nrepos = ["github:acme/pay"]\npagerduty_services = ["PSVC"]\n');
    upsertIndexedItem(db, {
      service: "nimbus",
      type: "service",
      externalId: "service:pay",
      title: "pay",
      modifiedAt: 1,
      syncedAt: 1,
      metadata: { repos: ["github:acme/pay"] },
    });
    recordFor(db, "pay", Date.now());
    db.run("UPDATE incident_record SET trigger_item_id = 'pagerduty:P1'");
    mkdirSync(join(dir, "runbooks"));
    writeFileSync(join(dir, "runbooks", "broken.toml"), "=", "utf8");
    const text = await brief({});
    expect(text).toContain("- pay: no owner known");
    expect(text).toContain("1 runbook file could not be read");
  });

  test("a malformed service block is said, and no configuration at all is no error", async () => {
    toml("[ci.service.pay]\nrepos = 5\n");
    expect(await brief()).toContain("declarations cannot be read");
    expect(await brief({ configDir: undefined as never })).not.toContain("cannot be read, so");
  });
});
