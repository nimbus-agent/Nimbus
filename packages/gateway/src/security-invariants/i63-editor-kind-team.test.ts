/**
 * I63 — a program that is not the owner's terminal or desktop app can give no answer in advance: it
 * changes no team vault, delegates no decision and opens no pairing window. The calls go through the
 * router, so the kind is the one the connection declared.
 */
import { describe, expect, test } from "bun:test";
import { DelegationStore } from "../engine/delegation-store.ts";
import { OWNER_WRITE_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { PairingWindow } from "../ipc/lan-pairing.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { tryDispatchPhase4Rpc } from "../ipc/server/dispatchers.ts";
import {
  auditRows,
  harness,
  setupDispatchersWiringTests,
} from "../ipc/server/testing/dispatchers-wiring.test-helpers.ts";
import { TEAM_VAULT_PREFIX } from "../teamvault/team-vault-keys.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { createMockVault } from "../vault/mock.ts";

const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];
const isOwner = (kind: ClientKind): boolean => kind === "cli" || kind === "ui";

/** Written out here, so that opening one of them to other programs is a change of this test too. */
const OWNER_ONLY = {
  "teamvault.put": "ERR_TEAMVAULT_FORBIDDEN_CLIENT",
  "teamvault.delete": "ERR_TEAMVAULT_FORBIDDEN_CLIENT",
  "teamvault.grant": "ERR_TEAMVAULT_FORBIDDEN_CLIENT",
  "teamvault.revoke": "ERR_TEAMVAULT_FORBIDDEN_CLIENT",
  "hitl.delegate": "ERR_HITL_FORBIDDEN_CLIENT",
  "hitl.revokeDelegation": "ERR_HITL_FORBIDDEN_CLIENT",
  "hitl.pendingQueue": "ERR_HITL_FORBIDDEN_CLIENT",
  "lan.openPairingWindow": "ERR_LAN_FORBIDDEN_CLIENT",
} as const;
const ANY_PROGRAM = ["teamvault.list", "hitl.listDelegations", "lan.getStatus", "lan.listPeers"];

const { freshIndex } = setupDispatchersWiringTests();

function gateway(kind: ClientKind) {
  const localIndex = freshIndex();
  const vault = createMockVault();
  const lanPairingWindow = new PairingWindow(60_000);
  const { ctx } = harness({ localIndex, vault, lanPairingWindow }, "approve", kind);
  const call = (method: string, params: unknown) => tryDispatchPhase4Rpc(ctx, method, params, "c1");
  return { db: localIndex.getDatabase(), vault, lanPairingWindow, call };
}

/** The refusal's message, or `undefined` when the call got past the check; and whether a param was read. */
async function attempt(method: string, kind: ClientKind) {
  let read = false;
  const params = new Proxy({} as Record<string, unknown>, {
    get: () => {
      read = true;
      return undefined;
    },
  });
  try {
    await gateway(kind).call(method, params);
  } catch (e) {
    const { rpcCode, message } = e as { rpcCode?: number; message: string };
    if (/^ERR_[A-Z]+_FORBIDDEN_CLIENT: /.test(message)) {
      expect(rpcCode).toBe(-32000);
      return { refused: message, read };
    }
  }
  return { refused: undefined, read };
}

describe("I63 — who may change what a colleague can do here", () => {
  test.each(Object.entries(OWNER_ONLY))("%s: only cli and ui", async (method, code) => {
    for (const kind of KINDS) {
      const { refused, read } = await attempt(method, kind);
      if (isOwner(kind)) {
        expect(refused, kind).toBeUndefined();
      } else {
        expect(refused, kind).toStartWith(`${code}: ${method} is only for the owner's CLI`);
        expect(read, kind).toBe(false);
      }
    }
  });

  test.each(ANY_PROGRAM)("%s: every program, as before", async (method) => {
    for (const kind of KINDS) expect((await attempt(method, kind)).refused, kind).toBeUndefined();
  });

  test("a refused program raises no prompt and changes nothing; the owner's own call does", async () => {
    const put = { entry: "prod", service: "aws", secrets: { "aws.access_key_id": "x" } };
    const grant = { entry: "prod", peerId: "peer:bob", toolId: "aws_lambda_list" };
    const delegate = {
      delegatePeer: "peer:bob",
      scopeKind: "service",
      scopeValue: "aws",
      expiresAt: Date.now() + 60_000,
    };
    const calls = [
      ["teamvault.put", put],
      ["teamvault.grant", grant],
      ["hitl.delegate", delegate],
      ["lan.openPairingWindow", {}],
    ] as const;
    for (const kind of KINDS) {
      const g = gateway(kind);
      for (const [method, params] of calls) await g.call(method, params).catch(() => {});
      const store = new TeamVaultStore(g.db);
      expect({
        kind,
        asked: auditRows(g.db, "teamvault.put").length,
        secrets: (await g.vault.listKeys(TEAM_VAULT_PREFIX)).length,
        granted: store.checkGrant("prod", "peer:bob", "aws_lambda_list"),
        delegations: new DelegationStore(g.db).listActive(Date.now()).length,
        pairing: g.lanPairingWindow.isOpen(),
      }).toEqual(
        isOwner(kind)
          ? { kind, asked: 1, secrets: 1, granted: true, delegations: 1, pairing: true }
          : { kind, asked: 0, secrets: 0, granted: false, delegations: 0, pairing: false },
      );
    }
  });
});
