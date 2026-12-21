import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { memVault } from "../../test/fixtures/data-test-helpers.ts";
import { addApiToken } from "../clips/clip-token-store.ts";
import { PairingWindowController } from "../clips/pairing-window.ts";
import { DelegationStore } from "../engine/delegation-store.ts";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { PanicInventory } from "../panic/panic-inventory.ts";
import { PanicLatch } from "../panic/panic-latch.ts";
import type { PanicResult } from "../panic/panic-run.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { createStreamRegistry } from "./engine-ask-stream.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import { type PanicSources, panicRpcDepsFrom } from "./panic-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { demoRefusal } from "./server/demo-gate.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

/**
 * `panic.plan` / `panic.run` (Phase 12 Wave 5, `nimbus panic`): owner-only, ROUTED through the real
 * phase-4 chain (`tryDispatchPhase4Rpc`), refused on LAN, absent from the renderer allowlist, and
 * never carrying a Vault value.
 */

const SECRET = "s3cr3t-panic-rpc-sentinel-0xC0FFEE";
const BASELINE: LocalBaseline = {
  retentionDays: 7,
  hitlRequired: new Set(),
  quorum: new Map(),
  capabilitiesDisabled: new Set(),
};

const openDbs: Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

function fixture(kind: ClientKind = "cli", vault: NimbusVault = memVault()) {
  const db = new Database(":memory:");
  openDbs.push(db);
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const store = new PolicyStore(db);
  const gate = new PolicyGate(store, BASELINE);
  const panicLatch = new PanicLatch();
  const ctx: ServerCtx = {
    options: {
      listenPath: "",
      vault,
      version: "test",
      localIndex,
      panicLatch,
      panicPolicy: { store, gate },
    },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => undefined,
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: () => kind,
  };
  const call = (method: string, params: unknown = {}) =>
    tryDispatchPhase4Rpc(ctx, method, params, "c1");
  return { db, vault, localIndex, panicLatch, ctx, call };
}

async function seed(f: ReturnType<typeof fixture>): Promise<void> {
  await f.vault.set("http_api.deployment_token", SECRET);
  await f.vault.set("github.pat", `${SECRET}-gh`);
  await addApiToken(f.vault, "clipper", `${SECRET}-clip`, ["clip"]);
  new DelegationStore(f.db).create({
    delegatePeer: "peer:a",
    scopeKind: "service",
    scopeValue: "github",
    expiresAt: Date.now() + 60_000,
  });
  const grants = new NamespaceStore(f.db);
  grants.publish("eng", []);
  grants.grant("eng", "peer:a", "viewer", false);
  f.localIndex.addLanPeer({
    peerId: "peer:a",
    peerPubkey: new Uint8Array(32).fill(3),
    direction: "inbound",
  });
}

const errOf = (p: Promise<unknown>) => p.then(() => undefined).catch((e: unknown) => e);

describe("panic.* routing and caller kind (I63)", () => {
  test("panic.run is served to cli and runs every step", async () => {
    const f = fixture("cli");
    await seed(f);
    const r = (await f.call("panic.run", { confirm: "panic" })) as PanicResult;
    expect(r.steps.map((s) => s.step)).toHaveLength(8);
    expect(r.counts.delegations).toBe(1);
    expect(f.panicLatch.tripped).toBe(true);
    expect(await f.vault.get("http_api.deployment_token")).toBeNull();
  });

  test("panic.run is refused to editor, mcp, http, chatops and undeclared, before anything changes", async () => {
    for (const kind of ["editor", "mcp", "http", "chatops", "unknown"] as const) {
      const f = fixture(kind);
      await seed(f);
      const err = await errOf(f.call("panic.run", { confirm: "panic" }));
      expect(err).toBeInstanceOf(RpcMethodError);
      expect((err as RpcMethodError).message).toMatch(/ERR_PANIC_FORBIDDEN_CLIENT/);
      expect(f.panicLatch.tripped).toBe(false);
      expect(await f.vault.get("http_api.deployment_token")).toBe(SECRET);
    }
  });

  test("panic.plan is served to cli and ui, refused to editor and the non-owner kinds", async () => {
    for (const kind of ["cli", "ui"] as const) {
      const f = fixture(kind);
      await seed(f);
      const inv = (await f.call("panic.plan")) as PanicInventory;
      expect(inv.counts.delegations).toBe(1);
      expect(inv.peers.map((p) => p.peerId)).toEqual(["peer:a"]);
    }
    for (const kind of ["editor", "mcp", "http", "chatops", "unknown"] as const) {
      const f = fixture(kind);
      await expect(f.call("panic.plan")).rejects.toThrow(/ERR_PANIC_FORBIDDEN_CLIENT/);
    }
  });

  test("the kind comes from the connection, never a param", async () => {
    const f = fixture("mcp");
    await expect(f.call("panic.run", { confirm: "panic", kind: "cli" })).rejects.toThrow(
      /ERR_PANIC_FORBIDDEN_CLIENT/,
    );
  });

  test("panic.run refuses any confirm other than the literal `panic`, before anything changes", async () => {
    const f = fixture("cli");
    await seed(f);
    for (const params of [{}, { confirm: "PANIC" }, { confirm: "yes" }, { confirm: true }, null]) {
      const err = await errOf(f.call("panic.run", params));
      expect((err as RpcMethodError).rpcCode).toBe(-32602);
      expect((err as RpcMethodError).message).toMatch(/ERR_PANIC_CONFIRM_REQUIRED/);
    }
    expect(f.panicLatch.tripped).toBe(false);
  });

  test("panic.plan takes no params", async () => {
    const f = fixture("cli");
    const err = await errOf(f.call("panic.plan", { anything: 1 }));
    expect((err as RpcMethodError).rpcCode).toBe(-32602);
    expect(await f.call("panic.plan", undefined)).toBeDefined();
  });

  test("a second panic.run while one is running is refused, not run twice", async () => {
    const f = fixture("cli");
    await seed(f);
    const first = f.call("panic.run", { confirm: "panic" });
    const second = await errOf(f.call("panic.run", { confirm: "panic" }));
    expect((second as RpcMethodError).message).toMatch(/ERR_PANIC_RUNNING/);
    await first;
    const runs = f.db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action_type = 'panic.run'`,
      )
      .get();
    expect(runs?.n).toBe(1);
    // After the first finishes, a later run is admitted again.
    expect(await f.call("panic.run", { confirm: "panic" })).toBeDefined();
  });

  test("a gateway with no index answers ERR_PANIC_UNAVAILABLE to the owner (still kind-checked first)", async () => {
    const f = fixture("cli");
    const { localIndex: _dropped, ...noIndex } = f.ctx.options;
    const ctx: ServerCtx = { ...f.ctx, options: noIndex };
    await expect(tryDispatchPhase4Rpc(ctx, "panic.plan", {}, "c1")).rejects.toThrow(
      /ERR_PANIC_UNAVAILABLE/,
    );
    const mcp: ServerCtx = { ...ctx, getClientKind: () => "mcp" };
    await expect(tryDispatchPhase4Rpc(mcp, "panic.plan", {}, "c1")).rejects.toThrow(
      /ERR_PANIC_FORBIDDEN_CLIENT/,
    );
  });

  test("an unknown panic.* method and other namespaces are not claimed", async () => {
    const f = fixture("cli");
    expect(await f.call("panic.other")).toBe(phase4RpcSkipped);
  });

  test("neither result carries a Vault value", async () => {
    const f = fixture("cli");
    await seed(f);
    const plan = JSON.stringify(await f.call("panic.plan"));
    const run = JSON.stringify(await f.call("panic.run", { confirm: "panic" }));
    expect(plan).toContain("github"); // negative control: the rotation list names the service
    expect(plan).not.toContain(SECRET);
    expect(run).not.toContain(SECRET);
  });

  test("panic.run is refused in the demo root (I41); panic.plan is a read", () => {
    expect(demoRefusal("panic.run")).toBeInstanceOf(RpcMethodError);
    expect(demoRefusal("panic.plan")).toBeUndefined();
  });
});

describe("panic wiring to the running services", () => {
  function sources(): {
    src: PanicSources;
    lanUp: { v: boolean };
    chatopsUp: { v: boolean };
    discoveryStops: { n: number };
  } {
    const f = fixture("cli");
    const lanUp = { v: true };
    const chatopsUp = { v: true };
    const discoveryStops = { n: 0 };
    const store = new PolicyStore(f.db);
    return {
      lanUp,
      chatopsUp,
      discoveryStops,
      src: {
        vault: f.vault,
        localIndex: f.localIndex,
        panicLatch: f.panicLatch,
        panicPolicy: { store, gate: new PolicyGate(store, BASELINE) },
        lanServer: {
          listenAddr: () => (lanUp.v ? { host: "127.0.0.1", port: 7475 } : undefined),
          stop: async () => {
            lanUp.v = false;
          },
        },
        federationDiscovery: {
          stop: async () => {
            discoveryStops.n++;
          },
        },
        chatopsRpcCtx: {
          isRunning: () => chatopsUp.v,
          stop: async () => {
            chatopsUp.v = false;
          },
        },
      },
    };
  }

  test("LAN running is listenAddr() !== undefined and ChatOps running is isRunning(); both are stopped", async () => {
    const s = sources();
    const deps = panicRpcDepsFrom(s.src);
    if (deps === undefined) throw new Error("deps expected");
    const plan = await deps.plan();
    expect(plan.counts.lan_stop).toBe(1);
    expect(plan.counts.chatops_stop).toBe(1);
    const r = await deps.run();
    expect(r.steps.find((x) => x.step === "lan_stop")).toMatchObject({ outcome: "done", count: 1 });
    expect(r.steps.find((x) => x.step === "chatops_stop")).toMatchObject({ count: 1 });
    expect(s.lanUp.v).toBe(false);
    expect(s.chatopsUp.v).toBe(false);
    expect(s.discoveryStops.n).toBe(1);
  });

  test("absent LAN and ChatOps are nothing_to_do", async () => {
    const s = sources();
    const { lanServer: _l, chatopsRpcCtx: _c, ...rest } = s.src;
    const deps = panicRpcDepsFrom(rest);
    if (deps === undefined) throw new Error("deps expected");
    const r = await deps.run();
    expect(r.steps.find((x) => x.step === "lan_stop")?.outcome).toBe("nothing_to_do");
    expect(r.steps.find((x) => x.step === "chatops_stop")?.count).toBe(0);
  });

  test("the gateway's clip pairing window is shut by the run (I30)", async () => {
    const s = sources();
    const clipPairingController = new PairingWindowController({
      nowMs: () => 1,
      genCode: () => "1",
    });
    clipPairingController.open("clipper", ["clip"]);
    const deps = panicRpcDepsFrom({ ...s.src, clipPairingController });
    if (deps === undefined) throw new Error("deps expected");
    await deps.run();
    expect(clipPairingController.isOpen()).toBe(false);
    expect(clipPairingController.confirm("1")).toBeNull();
  });

  test("no deps without an index, a latch or the policy store", () => {
    const s = sources();
    expect(panicRpcDepsFrom({ ...s.src, localIndex: undefined })).toBeUndefined();
    expect(panicRpcDepsFrom({ ...s.src, panicLatch: undefined })).toBeUndefined();
    expect(panicRpcDepsFrom({ ...s.src, panicPolicy: undefined })).toBeUndefined();
  });
});

describe("panic.* exposure (I5, I7)", () => {
  test("LAN: both methods refused; a sibling read is still admitted (negative control)", () => {
    const peer = { peerId: "p", writeAllowed: true };
    for (const m of ["panic.run", "panic.plan"]) {
      expect(() => checkLanMethodAllowed(m, peer)).toThrow(LanError);
      expect(() => checkLanMethodAllowed(m, peer)).toThrow(/not callable over LAN/);
    }
    expect(() => checkLanMethodAllowed("agents.ownership", peer)).not.toThrow();
  });

  test("Tauri: no panic.* method is on ALLOWED_METHODS", async () => {
    const repo = resolve(import.meta.dir, "..", "..", "..", "..");
    const rust = await Bun.file(
      join(repo, "packages", "ui", "src-tauri", "src", "gateway_bridge.rs"),
    ).text();
    const start = rust.indexOf("pub const ALLOWED_METHODS: &[&str] = &[");
    expect(start).toBeGreaterThan(-1);
    const block = rust.slice(start, rust.indexOf("];", start));
    const methods = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? "");
    expect(methods).toContain("oncall.pushedList"); // negative control: the parse found the list
    expect(methods.filter((m) => m.startsWith("panic."))).toEqual([]);
  });
});
