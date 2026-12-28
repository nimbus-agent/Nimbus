// Phase 12 slice 8 (W10): `deps.auditHistory` — params, the owner-kind gate (I63), the LAN refusal (I5), the Tauri
// allowlist (I7) and the demo gateway.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { bump, DAY, freshDb, NOW, pr, service } from "../agents/_lib/__fixtures__/deps-seed.ts";
import { OWNER_READ_BY_KIND } from "./_lib/owner-kinds.ts";
import {
  DEPS_AUDIT_HISTORY_METHOD,
  DEPS_FORBIDDEN_CLIENT,
  type DepsAuditHistoryReply,
  DepsRpcError,
  dispatchDepsRpc,
  requireDepsAuditHistoryParams,
} from "./deps-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { demoRefusal } from "./server/demo-gate.ts";

const CTX = { db: freshDb(), now: () => NOW };
service(CTX.db, "pay", ["github:acme/pay"]);
pr(CTX.db, {
  id: "m1",
  number: 7,
  state: "merged",
  mergedAt: NOW - 30 * DAY,
  bumps: [bump({ to: "4.17.21" })],
});

async function call(params: unknown, kind: ClientKind = "cli", method = DEPS_AUDIT_HISTORY_METHOD) {
  return dispatchDepsRpc(method, params, CTX, { kind });
}

async function rejection(p: Promise<unknown>): Promise<DepsRpcError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (!(e instanceof DepsRpcError)) throw new Error(`expected a DepsRpcError, got ${String(e)}`);
  return e;
}

describe("deps.auditHistory", () => {
  test("answers the owner with the typed history and its Markdown", async () => {
    const out = await call({ pkg: " lodash ", service: "pay" });
    if (out.kind !== "hit") throw new Error("miss");
    const r = out.value as DepsAuditHistoryReply;
    expect(r.kind).toBe("deps_audit_history");
    expect(r.pkg).toBe("lodash");
    expect(r.service).toBe("pay");
    expect(r.readAtMs).toBe(NOW);
    expect(r.repos[0]?.versions[0]?.version).toBe("4.17.21");
    expect(r).not.toHaveProperty("ok");
    expect(r.markdown).toContain("# Version history of lodash");
  });

  test("an unknown method in the namespace is a miss", async () => {
    expect(await call({ pkg: "x" }, "cli", "deps.nope")).toEqual({ kind: "miss" });
  });

  test("pkg 1..214 after trim, service optional, unknown keys refused: -32602", async () => {
    for (const bad of [
      undefined,
      null,
      [],
      {},
      { pkg: "" },
      { pkg: "   " },
      { pkg: 5 },
      { pkg: "a".repeat(215) },
      { pkg: "lodash", service: "" },
      { pkg: "lodash", service: 1 },
      { pkg: "lodash", extra: true },
    ]) {
      expect((await rejection(call(bad))).rpcCode).toBe(-32602);
    }
    expect(requireDepsAuditHistoryParams({ pkg: ` ${"a".repeat(214)} ` }).pkg).toHaveLength(214);
  });

  test("an unknown or ambiguous service is -32602", async () => {
    const e = await rejection(call({ pkg: "lodash", service: "nope" }));
    expect(e.rpcCode).toBe(-32602);
    expect(e.message).toBe("deps.auditHistory: unknown service 'nope'");
  });

  test("every non-owner kind is refused before the params are read; the owner kinds are served", async () => {
    for (const kind of Object.keys(OWNER_READ_BY_KIND) as ClientKind[]) {
      if (OWNER_READ_BY_KIND[kind]) {
        expect((await call({ pkg: "lodash" }, kind)).kind).toBe("hit");
      } else {
        const e = await rejection(call({ bad: true }, kind));
        expect(e.rpcCode).toBe(-32000);
        expect(e.message).toBe(DEPS_FORBIDDEN_CLIENT);
      }
    }
  });

  test("refused over LAN (I5), served on a demo gateway, absent from the Tauri allowlist (I7)", () => {
    expect(() =>
      checkLanMethodAllowed(DEPS_AUDIT_HISTORY_METHOD, { peerId: "p", writeAllowed: true }),
    ).toThrow("ERR_METHOD_NOT_ALLOWED");
    expect(demoRefusal(DEPS_AUDIT_HISTORY_METHOD)).toBeUndefined();
    const bridge = readFileSync(
      join(import.meta.dir, "..", "..", "..", "ui", "src-tauri", "src", "gateway_bridge.rs"),
      "utf8",
    );
    expect(bridge).not.toContain('"deps.');
  });
});
