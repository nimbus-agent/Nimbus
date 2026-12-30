import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { federationConsent } from "../../federation/consent-broker.ts";
import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { FederationCaller, FederationRpcContext } from "../federation-rpc.ts";

/** This computer's own command line, which does everything a person here does. */
export const OWNER: FederationCaller = { via: "local", kind: "cli" };
/** A paired colleague over the network, who stays connected. */
export const COLLEAGUE: FederationCaller = { via: "lan", gone: new AbortController().signal };

/** The same gateway, asked by a colleague. */
export function asColleague(ctx: FederationRpcContext): FederationRpcContext {
  return { ...ctx, caller: COLLEAGUE };
}

/** One test file's own state and hooks. Call it once, at the top of the file. `ctx()` is the owner's. */
export function setupFederationRpcTests() {
  let db: Database;

  let index: LocalIndex;

  let notes: Array<{ method: string; params: unknown }>;

  function ctx(): FederationRpcContext {
    return {
      db,
      consentTimeoutMs: 1000,
      caller: OWNER,
      notify: (method, params) => notes.push({ method, params }),
      discovery: new InMemoryDiscoveryProvider([
        { instanceName: "bob", host: "gateway-b.test", port: 7475 },
      ]),
      pairing: new PeerPairing(index),
    };
  }

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 38);
    index = new LocalIndex(db);
    notes = [];
  });

  afterEach(() => {
    db.close();
    federationConsent.setBroadcast(() => {});
  });

  return {
    get db() {
      return db;
    },
    get index() {
      return index;
    },
    get notes() {
      return notes;
    },
    ctx,
  };
}
