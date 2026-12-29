/**
 * Who may call each `federation.*` method. A program on this computer is known by the kind its
 * connection declared, a colleague by the encrypted connection. The three lists are written out here,
 * so that a change of the table has to be a change of the test as well.
 */
import { describe, expect, test } from "bun:test";
import { NamespaceStore } from "../federation/namespace-store.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { OWNER_WRITE_BY_KIND } from "./_lib/owner-kinds.ts";
import { LOCAL_CALLER_BY_METHOD } from "./federation-rpc/callers.ts";
import {
  dispatchFederationRpc,
  type FederationCaller,
  type FederationRpcContext,
} from "./federation-rpc.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { setupFederationRpcTests } from "./testing/federation-rpc.test-helpers.ts";

const ANY_PROGRAM = [
  "federation.ask",
  "federation.askExpertise",
  "federation.askInvoke",
  "federation.discover",
  "federation.peers",
  "federation.shareForward",
  "team.auditMerged",
];
const OWNER_ONLY = [
  "federation.approvalRespond",
  "federation.consentRespond",
  "federation.namespace.grant",
  "federation.namespace.publish",
  "federation.namespace.revoke",
  "federation.pair",
  "federation.preflightRespond",
  "federation.quorumRespond",
];
const COLLEAGUE_ONLY = [
  "federation.auditExport",
  "federation.expertise",
  "federation.invoke",
  "federation.policy",
  "federation.preflight",
  "federation.probe",
  "federation.purge",
  "federation.query",
  "federation.requestApproval",
  "federation.shareReceive",
];

const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];
const COLLEAGUE: FederationCaller = { via: "lan", gone: new AbortController().signal };

const fixture = setupFederationRpcTests();

/** Calls `method` and says whether the call got past the check, and whether a handler read a parameter. */
async function attempt(method: string, caller: FederationCaller) {
  let read = false;
  const params = new Proxy({} as Record<string, unknown>, {
    get: () => {
      read = true;
      return undefined;
    },
  });
  const ctx: FederationRpcContext = { ...fixture.ctx(), caller };
  try {
    const out = await dispatchFederationRpc(method, params, ctx);
    return { refused: undefined, found: out.kind === "hit", read };
  } catch (e) {
    const { rpcCode, message } = e as { rpcCode?: number; message: string };
    const refused = /^ERR_FEDERATION_(PEER_ONLY|FORBIDDEN_CLIENT): /.exec(message)?.[1];
    if (refused !== undefined) expect(rpcCode).toBe(-32000);
    return { refused, found: true, read };
  }
}

describe("who may call a federation method", () => {
  test("every method is in exactly one of the three lists", () => {
    const all = [...ANY_PROGRAM, ...OWNER_ONLY, ...COLLEAGUE_ONLY].sort();
    expect(Object.keys(LOCAL_CALLER_BY_METHOD).sort()).toEqual(all);
    expect(new Set(all).size).toBe(25);
  });

  test.each(ANY_PROGRAM)("%s: any program on this computer", async (method) => {
    for (const kind of KINDS) {
      const { refused, found } = await attempt(method, { via: "local", kind });
      expect({ kind, refused, found }).toEqual({ kind, refused: undefined, found: true });
    }
  });

  test.each(OWNER_ONLY)("%s: only a connection that declared cli or ui", async (method) => {
    for (const kind of KINDS) {
      const { refused, found, read } = await attempt(method, { via: "local", kind });
      const owner = kind === "cli" || kind === "ui";
      expect({ kind, refused, found }).toEqual({
        kind,
        refused: owner ? undefined : "FORBIDDEN_CLIENT",
        found: true,
      });
      // Whoever is refused learns nothing from the parameters: the check comes before the first of them.
      if (!owner) expect(read).toBe(false);
    }
  });

  test.each(COLLEAGUE_ONLY)("%s: nobody here, whatever kind it declared", async (method) => {
    for (const kind of KINDS) {
      expect(await attempt(method, { via: "local", kind })).toEqual({
        refused: "PEER_ONLY",
        found: true,
        read: false,
      });
    }
  });

  test("a colleague passes the check: what they may call is the network's own list (I5)", async () => {
    for (const method of [...COLLEAGUE_ONLY, "federation.quorumRespond"]) {
      const { refused, found } = await attempt(method, COLLEAGUE);
      expect({ method, refused, found }).toEqual({ method, refused: undefined, found: true });
    }
  });

  test("an unknown method stays unknown", async () => {
    const unknown = { via: "local", kind: "unknown" } as const;
    expect(await attempt("federation.nothing", unknown)).toMatchObject({ found: false });
    expect(await attempt("toString", unknown)).toMatchObject({ found: false });
  });
});

describe("a colleague's name written by a program on this computer", () => {
  test("runs no shared tool and reads no namespace", async () => {
    const vault = new TeamVaultStore(fixture.db);
    vault.createEntry("prod", "github", "owner");
    vault.grant("prod", "peer:real", "github_pr_list");
    const namespaces = new NamespaceStore(fixture.db);
    namespaces.publish("project:zurich", [{ kind: "service", value: "github" }]);
    namespaces.grant("project:zurich", "peer:real", "viewer", true);
    let runs = 0;
    const ctx: FederationRpcContext = {
      ...fixture.ctx(),
      caller: { via: "local", kind: "cli" },
      teamVault: {
        quorumFor: () => undefined,
        runTool: async () => {
          runs += 1;
          return {};
        },
        isConnectorAllowed: () => true,
      },
    };
    const rows = () => fixture.db.query("SELECT COUNT(*) AS n FROM audit_log").get();
    const before = rows();
    const invoke = { peerId: "peer:real", entry: "prod", toolId: "github_pr_list", purpose: "x" };
    await expect(dispatchFederationRpc("federation.invoke", invoke, ctx)).rejects.toThrow(
      "ERR_FEDERATION_PEER_ONLY: federation.invoke",
    );
    const query = { peerId: "peer:real", namespace: "project:zurich", purpose: "x" };
    await expect(dispatchFederationRpc("federation.query", query, ctx)).rejects.toThrow(
      "ERR_FEDERATION_PEER_ONLY: federation.query",
    );
    expect(runs).toBe(0);
    expect(rows()).toEqual(before);
  });
});

test("the network's list and this table agree on what a colleague can reach", () => {
  const reachable = Object.keys(LOCAL_CALLER_BY_METHOD).filter((method) => {
    try {
      checkLanMethodAllowed(method, { peerId: "peer:x", writeAllowed: false });
      return true;
    } catch {
      return false;
    }
  });
  expect(reachable.sort()).toEqual([...COLLEAGUE_ONLY, "federation.quorumRespond"].sort());
});
