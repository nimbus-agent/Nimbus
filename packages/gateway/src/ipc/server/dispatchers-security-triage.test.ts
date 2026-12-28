// Phase 12 slice 5 (T9): `security.triage` is ROUTED, not just handled. It reaches its handler through the
// phase 4 chain with the connection's id and declared kind; an unwired gateway skips it; a demo gateway
// refuses it at the demo gate (I41); and no other surface (Tauri, HTTP, the MCP server) can name it.
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { NOW } from "../../agents/_lib/__fixtures__/security-seed.ts";
import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { SecurityTriageMakeExecutor } from "../../platform/security-triage-executor-slot.ts";
import { createMockVault } from "../../vault/mock.ts";
import { ConsentCoordinatorImpl } from "../consent.ts";
import { createStreamRegistry } from "../engine-ask-stream.ts";
import { checkLanMethodAllowed } from "../lan-rpc.ts";
import type { ClientKind } from "./client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./context.ts";
import { demoRefusal } from "./demo-gate.ts";
import { tryDispatchPhase4Rpc, tryDispatchSecurityTriageRpc } from "./dispatchers.ts";
import { RpcMethodError } from "./rpc-error.ts";

const REPO = join(import.meta.dir, "..", "..", "..", "..", "..");

/** Every source file of the MCP server, so that a tool in a new file is read too. */
function mcpServerSources(): string[] {
  const dir = join(REPO, "packages", "cli", "src", "mcp");
  return [...new Bun.Glob("**/*.ts").scanSync(dir)]
    .filter((f) => !/\.test(-helpers)?\.ts$/.test(f))
    .map((f) => join(dir, f));
}

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

type Wiring = {
  readonly ctx: ServerCtx;
  readonly actions: PlannedAction[];
  readonly clients: string[];
};

function makeCtx(
  kind: ClientKind,
  o: { wired?: boolean; ready?: boolean; sonarUrl?: string } = {},
): Wiring {
  const db = createMemoryIndexDb();
  dbs.push(db);
  upsertIndexedItem(db, {
    service: "sonarqube",
    type: "security_hotspot",
    externalId: "HS-1",
    title: "hotspot",
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: { key: "HS-1", status: "TO_REVIEW" },
  });
  const actions: PlannedAction[] = [];
  const clients: string[] = [];
  const make: SecurityTriageMakeExecutor = ({ clientId }) => {
    clients.push(clientId);
    return {
      execute: async (a: PlannedAction) => {
        actions.push(a);
        return { status: "ok" as const, result: { ok: true } };
      },
    } as unknown as ReturnType<SecurityTriageMakeExecutor>;
  };
  const vault = createMockVault();
  if (o.sonarUrl !== undefined) void vault.set("sonarqube.url", o.sonarUrl);
  const ctx = {
    options: {
      listenPath: "",
      vault,
      version: "test",
      localIndex: new LocalIndex(db),
      ...(o.wired === false ? {} : { securityTriage: { make, ready: () => o.ready ?? true } }),
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => kind,
  } as unknown as ServerCtx;
  return { ctx, actions, clients };
}

const PARAMS = { finding: "sonarqube:HS-1", verb: "resolve" };

describe("security.triage routing", () => {
  test("reaches the handler THROUGH the phase 4 chain, with the connection's id", async () => {
    const w = makeCtx("cli");
    const out = await tryDispatchPhase4Rpc(w.ctx, "security.triage", PARAMS, "conn-7");
    expect(out).toEqual({
      outcome: "executed",
      finding: "sonarqube:HS-1",
      actionType: "sonarqube.hotspot.change_status",
    });
    expect(w.clients).toEqual(["conn-7"]);
    expect(w.actions[0]?.payload?.["input"]).toEqual({
      hotspotKey: "HS-1",
      status: "REVIEWED",
      resolution: "FIXED",
    });
  });

  test("the kind comes from the connection: editor and the rest get ERR_SECURITY_FORBIDDEN_CLIENT (I63)", async () => {
    for (const kind of ["editor", "mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
      const w = makeCtx(kind);
      const err = await tryDispatchPhase4Rpc(w.ctx, "security.triage", PARAMS, "c1").catch(
        (e: unknown) => e,
      );
      expect(err, kind).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).rpcCode, kind).toBe(-32000);
      expect((err as RpcMethodError).message, kind).toContain("ERR_SECURITY_FORBIDDEN_CLIENT");
      expect(w.clients, kind).toEqual([]);
    }
  });

  test("the Vault's sonarqube.url decides ACKNOWLEDGED: a Cloud host is refused, a Server host is sent", async () => {
    const params = { finding: "sonarqube:HS-1", verb: "review", resolution: "acknowledged" };
    const cloud = makeCtx("ui", { sonarUrl: "https://sonarcloud.io" });
    const refused = (await tryDispatchPhase4Rpc(cloud.ctx, "security.triage", params, "c")) as {
      outcome: string;
    };
    expect(refused.outcome).toBe("refused");
    expect(cloud.clients).toEqual([]);
    const server = makeCtx("ui", { sonarUrl: "https://sonar.acme.internal" });
    const sent = (await tryDispatchPhase4Rpc(server.ctx, "security.triage", params, "c")) as {
      outcome: string;
    };
    expect(sent.outcome).toBe("executed");
  });

  test("an unbound executor is ERR_SECURITY_TRIAGE_UNAVAILABLE; an unwired gateway and other methods skip", async () => {
    const unbound = makeCtx("cli", { ready: false });
    const err = await tryDispatchPhase4Rpc(unbound.ctx, "security.triage", PARAMS, "c").catch(
      (e: unknown) => e,
    );
    expect((err as RpcMethodError).message).toContain("ERR_SECURITY_TRIAGE_UNAVAILABLE");
    expect(
      await tryDispatchSecurityTriageRpc(
        makeCtx("cli", { wired: false }).ctx,
        "security.triage",
        PARAMS,
        "c",
      ),
    ).toBe(phase4RpcSkipped);
    expect(await tryDispatchSecurityTriageRpc(makeCtx("cli").ctx, "security.scan", {}, "c")).toBe(
      phase4RpcSkipped,
    );
  });

  test("a malformed call is -32602 (the handler's own errors become RpcMethodError)", async () => {
    const err = await tryDispatchPhase4Rpc(
      makeCtx("cli").ctx,
      "security.triage",
      { finding: "sonarqube:HS-1", verb: "nuke" },
      "c",
    ).catch((e: unknown) => e);
    expect((err as RpcMethodError).rpcCode).toBe(-32602);
  });
});

describe("security.triage on every other surface", () => {
  test("a demo gateway refuses it (I41)", () => {
    expect(demoRefusal("security.triage")?.message).toContain("ERR_DEMO_FORBIDDEN");
    // Negative control: the read methods of the namespace are not demo-refused.
    expect(demoRefusal("security.scan")).toBeUndefined();
  });

  test("LAN refuses it through the whole security namespace, with and without a write grant (I5)", () => {
    for (const writeAllowed of [true, false]) {
      expect(() =>
        checkLanMethodAllowed("security.triage", { peerId: "p", writeAllowed }),
      ).toThrow();
    }
  });

  test("absent from the Tauri ALLOWED_METHODS (I7)", () => {
    const rust = readFileSync(
      join(REPO, "packages", "ui", "src-tauri", "src", "gateway_bridge.rs"),
      "utf8",
    );
    const start = rust.indexOf("pub const ALLOWED_METHODS: &[&str] = &[");
    expect(start).toBeGreaterThan(-1);
    const methods = [...rust.slice(start, rust.indexOf("];", start)).matchAll(/"([^"]+)"/g)].map(
      (m) => m[1] ?? "",
    );
    expect(methods).toContain("oncall.pushedList"); // negative control: the parse found the list
    expect(methods.filter((m) => m.startsWith("security."))).toEqual([]);
  });

  test("absent from the HTTP routes (I13) and the MCP server", () => {
    const mcp = mcpServerSources();
    expect(mcp).toContain(join(REPO, "packages", "cli", "src", "mcp", "adapter.ts"));
    const files = [
      join(REPO, "packages", "gateway", "src", "ipc", "http-routes.ts"),
      join(REPO, "packages", "gateway", "src", "ipc", "http-route-auth.ts"),
      join(REPO, "packages", "gateway", "src", "ipc", "http-write-routes", "allowlist.ts"),
      join(REPO, "packages", "cli", "src", "commands", "mcp-server.ts"),
      ...mcp,
    ];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect(text.length, f).toBeGreaterThan(0);
      expect(text, f).not.toContain("security.triage");
      expect(text, f).not.toContain("/triage");
    }
  });
});
