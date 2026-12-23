/**
 * I67 (reveal half) — customer identifiers leave to an agent only for an item the owner revealed, and
 * `guard.reveal` takes effect only on the owner's HITL approval: a person (not `--yes`, a script, a
 * delegate or a remote answer) on the requesting connection, typing `reveal to agents`. No agent can
 * propose it, no delegate can answer it, no non-owner connection can ask for it.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { createAgentDoor } from "../connectors/connector-writes/agent-door-runtime.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import {
  HITL_REQUIRED,
  isOwnerOnlyActionType,
  NO_POLICY_OVERLAY,
  ToolExecutor,
} from "../engine/executor.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { ConsentCoordinator } from "../ipc/consent.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import { tryDispatchGuardRpc } from "../ipc/server/dispatchers/guard-rpcs.ts";

const SRC = join(import.meta.dir, "..");
const read = (rel: string): string => readFileSync(join(SRC, rel), "utf8");
const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 't', 0, 0)",
  );
});
afterEach(() => db.close());

describe("I67 — guard.reveal is a human-only, typed, owner-only HITL action", () => {
  test("it is in the frozen HITL set and owner-only (no delegate may answer it)", () => {
    expect(HITL_REQUIRED.has("guard.reveal")).toBe(true);
    expect(isOwnerOnlyActionType("guard.reveal")).toBe(true);
  });

  test("the executor asks the LOCAL owner to type `reveal to agents`; an active delegate is never asked", async () => {
    let remote = 0;
    const confirmTexts: string[] = [];
    const exec = new ToolExecutor(
      {
        requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
        requestConfirmedApproval: async (req) => {
          confirmTexts.push(req.confirmText);
          return { approved: true, typed: req.confirmText, answerSource: "human" as const };
        },
      },
      { recordAudit: () => {} },
      { dispatch: async () => ({}) },
      {
        store: { activeDelegateFor: () => true, activeDelegateePeer: () => "peer-1" },
        isOperatorValid: () => true,
        requestRemote: async () => {
          remote += 1;
          return { kind: "answered", peerId: "peer-1", approved: true };
        },
        requestRemoteConfirmed: async (_t, text) => {
          remote += 1;
          return { kind: "answered", peerId: "peer-1", approved: true, typed: text };
        },
      },
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    expect(await exec.gate({ type: "guard.reveal", payload: { itemId: "zendesk:1" } })).toBe(
      "proceed",
    );
    expect(remote).toBe(0);
    expect(confirmTexts).toEqual(["reveal to agents"]);
  });

  test("the agent door refuses a guard.reveal proposal: ERR_CAPTURE_ACTION_NOT_PROPOSABLE", async () => {
    const doorDb = new Database(":memory:");
    try {
      runIndexedSchemaMigrations(doorDb, 97);
      const door = createAgentDoor({
        db: doorDb,
        enforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>() }) as never,
        listServerTools: async () => ({}),
        tribalKbConfig: () => undefined,
        userMcpPolicy: { userMcpModelAccessAllowed: () => true },
        isServiceConfigured: async () => true,
        now: () => 1_000,
      });
      for (const type of ["guard.reveal", "guard.revealRevoke", "guard.revealList"]) {
        expect(door.verdict(type).kind).not.toBe("proposable");
        expect(await door.verifyDefinition(type)).toMatchObject({
          ok: false,
          code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        });
      }
      expect(await door.acceptedTypes()).not.toContain("guard.reveal");
    } finally {
      doorDb.close();
    }
  });

  describe("through the server's dispatcher", () => {
    function ctxOf(
      kind: ClientKind,
      answerSource: "human" | "auto" | "script" | "delegate" | "remote" | "unknown",
      typed = "reveal to agents",
    ): { ctx: ServerCtx; askedOn: string[] } {
      const askedOn: string[] = [];
      const impl: ConsentCoordinator = {
        requestConsent: async () => ({ approved: true, answerSource }),
        requestConfirmedConsent: async (clientId) => {
          askedOn.push(clientId);
          return { approved: true, typed, answerSource };
        },
        rejectAllPending: () => {},
        pendingCount: () => 0,
      };
      const ctx = {
        consentImpl: impl,
        options: { localIndex: new LocalIndex(db) },
        getClientKind: () => kind,
      } as unknown as ServerCtx;
      return { ctx, askedOn };
    }
    const count = (): number =>
      (db.query("SELECT COUNT(*) AS n FROM guard_reveal").get() as { n: number }).n;

    test("only a person's answer, on the requesting connection, writes a reveal", async () => {
      for (const source of ["auto", "script", "delegate", "remote", "unknown"] as const) {
        const { ctx } = ctxOf("cli", source);
        await tryDispatchGuardRpc(ctx, "guard.reveal", { itemId: "zendesk:1" }, "c1");
        expect(count()).toBe(0);
      }
      const typo = ctxOf("cli", "human", "reveal");
      await tryDispatchGuardRpc(typo.ctx, "guard.reveal", { itemId: "zendesk:1" }, "c1");
      expect(count()).toBe(0);
      const person = ctxOf("ui", "human");
      await tryDispatchGuardRpc(person.ctx, "guard.reveal", { itemId: "zendesk:1" }, "c9");
      expect(person.askedOn).toEqual(["c9"]);
      expect(count()).toBe(1);
    });

    test("a non-owner connection is refused before anyone is asked", async () => {
      for (const kind of [
        "mcp",
        "editor",
        "unknown",
        "http",
        "chatops",
        "fleet",
        "push",
      ] as const) {
        const { ctx, askedOn } = ctxOf(kind, "human");
        await expect(
          tryDispatchGuardRpc(ctx, "guard.reveal", { itemId: "zendesk:1" }, "c1"),
        ).rejects.toThrow("ERR_GUARD_FORBIDDEN_CLIENT");
        expect(askedOn).toEqual([]);
      }
      expect(count()).toBe(0);
    });
  });

  test("LAN refuses every guard method", () => {
    for (const m of ["guard.reveal", "guard.revealList", "guard.revealRevoke"]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(
        "ERR_METHOD_NOT_ALLOWED",
      );
    }
  });

  test("wiring: the approval is human-only and typed, and only the guard dispatcher can ask it", () => {
    const actions = stripComments(read("guard/guard-actions.ts"));
    expect(actions).toMatch(/bindConsentChannel\(\s*humanOnlyConsent\(\s*ctx\.consentImpl,/);
    expect(actions).not.toMatch(/bindConsentChannel\(\s*ctx\.consentImpl/);
    expect(actions).toContain('if (gate === "proceed") return "approved";');
    const confirm = stripComments(read("guard/guard-confirm.ts"));
    expect(confirm).not.toMatch(/\bimport\b/);
    expect(stripComments(read("engine/executor.ts"))).toMatch(
      /const guard = guardConfirmPlan\(action\.type\);\s*if \(guard !== undefined\) return guard;/,
    );
    // Only the dispatchers import the approval (the executor reads the leaf).
    const importers = sourceFiles(SRC)
      .filter((f) => /from "[./]*\/?(?:guard\/)?guard-actions\.ts"/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replaceAll("\\", "/"))
      .sort();
    expect(importers).toEqual([
      "ipc/server/dispatchers/guard-rpcs.ts",
      "ipc/server/dispatchers/honeytoken-rpcs.ts", // I69: ending an alert
    ]);
    // The reveal is written only after an approval, and only by the reveal handler.
    const rpc = stripComments(read("ipc/guard-rpc.ts"));
    const handler = rpc.slice(
      rpc.indexOf("async function reveal("),
      rpc.indexOf("function revealList("),
    );
    const approved = handler.indexOf('if (outcome !== "approved") return');
    const write = handler.indexOf("INSERT INTO guard_reveal");
    expect(approved).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(approved);
    const writers = sourceFiles(SRC).filter((f) =>
      /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+guard_reveal/i.test(readFileSync(f, "utf8")),
    );
    expect(writers.map((f) => relative(SRC, f).replaceAll("\\", "/"))).toEqual([
      "ipc/guard-rpc.ts",
    ]);
    // The kind check comes before the wiring and the handlers.
    const dispatch = rpc.slice(rpc.indexOf("export async function dispatchGuardRevealRpc("));
    expect(dispatch.indexOf("isOwnerWriteKind(callerKind)")).toBeLessThan(
      dispatch.indexOf("depsFor()"),
    );
  });
});
