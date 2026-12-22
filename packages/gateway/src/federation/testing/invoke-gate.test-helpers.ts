import { Database } from "bun:sqlite";
import { isConnectorCodeExecutionToolId } from "../../connectors/connector-code-execution-tool-ids.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { TeamVaultStore } from "../../teamvault/team-vault-store.ts";
import type { InvokeGateCtx } from "../invoke-gate.ts";

export function freshCtx(over: Partial<InvokeGateCtx> = {}): { db: Database; ctx: InvokeGateCtx } {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 35);
  const store = new TeamVaultStore(db);
  store.createEntry("prod-aws", "aws", "owner", 1000);
  store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 1000);
  const ctx: InvokeGateCtx = {
    db,
    store,
    quorumFor: () => undefined, // no quorum by default
    runQuorum: async () => ({ outcome: "approved", approvers: [] }),
    runTool: async () => ({ stopped: true }),
    // REQUIRED field: the production predicate, so every case here also proves it over-blocks nothing.
    isCodeExecutionForbiddenToolId: isConnectorCodeExecutionToolId,
    // REQUIRED field: an ungoverned gateway's allowlist, which allows every connector.
    isConnectorAllowed: () => true,
    now: () => 5000,
    ...over,
  };
  return { db, ctx };
}
