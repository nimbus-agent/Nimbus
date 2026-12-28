/**
 * I67 (commit half) — `guard.allow` takes effect only on the owner's human typed approval: a person on the
 * requesting connection, typing `allow this commit`. No agent can propose it, no delegate can answer it, no
 * non-owner connection can ask for it, and only the approved handler writes the allowance.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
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
import { GUARD_CONFIRM_TEXT } from "../guard/guard-confirm.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";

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

describe("I67 — guard.allow is a human-only, typed, owner-only HITL action", () => {
  test("it is in the frozen HITL set, owner-only, and typed `allow this commit`", () => {
    expect(HITL_REQUIRED.has("guard.allow")).toBe(true);
    expect(isOwnerOnlyActionType("guard.allow")).toBe(true);
    expect(GUARD_CONFIRM_TEXT["guard.allow"]).toBe("allow this commit");
  });

  test("the executor asks the LOCAL owner to type it; an active delegate is never asked", async () => {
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
    const action = { type: "guard.allow", payload: { repository: "/r/.git", matches: "1 match" } };
    expect(await exec.gate(action)).toBe("proceed");
    expect(remote).toBe(0);
    expect(confirmTexts).toEqual(["allow this commit"]);
  });

  test("the agent door refuses a guard.allow proposal: ERR_CAPTURE_ACTION_NOT_PROPOSABLE", async () => {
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
      for (const type of ["guard.allow", "guard.allowCommit", "guard.consumeAllow"]) {
        expect(door.verdict(type).kind).not.toBe("proposable");
        expect(await door.verifyDefinition(type)).toMatchObject({
          ok: false,
          code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        });
      }
      expect(await door.acceptedTypes()).not.toContain("guard.allow");
    } finally {
      doorDb.close();
    }
  });

  test("LAN refuses every commit-check method", () => {
    for (const m of [
      "guard.checkStaged",
      "guard.consumeAllow",
      "guard.allowCommit",
      "guard.show",
    ]) {
      expect(() => checkLanMethodAllowed(m, { peerId: "p", writeAllowed: true })).toThrow(
        "ERR_METHOD_NOT_ALLOWED",
      );
    }
  });

  test("wiring: the allowance is written only after an approval, only by the commit handler, kind first", () => {
    const rpc = stripComments(read("ipc/guard-commit-rpc.ts"));
    const handler = rpc.slice(
      rpc.indexOf("async function allowCommit("),
      rpc.indexOf("function show("),
    );
    const approved = handler.indexOf('if (outcome !== "approved") return');
    const write = handler.indexOf("INSERT INTO guard_allow");
    expect(approved).toBeGreaterThan(-1);
    expect(write).toBeGreaterThan(approved);
    const writers = sourceFiles(SRC).filter((f) =>
      /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+guard_allow/i.test(readFileSync(f, "utf8")),
    );
    expect(writers.map((f) => relative(SRC, f).replaceAll("\\", "/"))).toEqual([
      "ipc/guard-commit-rpc.ts",
    ]);
    const dispatch = rpc.slice(rpc.indexOf("export async function dispatchGuardCommitRpc("));
    expect(dispatch.indexOf("isOwnerWriteKind(callerKind)")).toBeGreaterThan(-1);
    expect(dispatch.indexOf("isOwnerWriteKind(callerKind)")).toBeLessThan(
      dispatch.indexOf("depsFor()"),
    );
    // Ruling R1: the prompt's count is the gateway's record of the blocked commit, never a client's claim,
    // and the allowance is spent only after the commit's match keys are found inside the approved set.
    expect(handler).toContain("deps.state.blocked.get(repo.key)");
    expect(handler).not.toContain('matchCount"]');
    const consume = rpc.slice(
      rpc.indexOf("function consumeAllow("),
      rpc.indexOf("async function allowCommit("),
    );
    const covered = consume.indexOf("isCoveredBy(keys, approved)");
    const spend = consume.indexOf("DELETE FROM guard_allow WHERE repo_key = ? AND expires_at > ?");
    expect(covered).toBeGreaterThan(-1);
    expect(spend).toBeGreaterThan(covered);
    expect(consume).toMatch(/const used =\s*covered &&/);
    // The dispatcher asks the approval as `guard.allow` through the human-only runGuardApproval.
    const route = stripComments(read("ipc/server/dispatchers/guard-rpcs.ts"));
    expect(route).toMatch(/runGuardApproval\(ctx, clientId, \{ type: "guard\.allow"/);
  });
});
