import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
import { readRepoStates, supplyChainStore } from "../../supplychain/store.ts";
import type { ConnectorRpcHandlerContext } from "./context.ts";
import { handleConnectorRemove } from "./removal.ts";

let fixture: RpcFixture;
beforeEach(() => {
  fixture = createRpcFixture();
});
afterEach(() => {
  fixture.cleanup();
});

/** Every connector whose usage or billing syncables live and die with it. */
const COMPANIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["github", ["github_actions", "github_billing", "supply_chain"]],
  ["gitlab", ["gitlab_billing"]],
  ["bitbucket", ["bitbucket_billing"]],
  ["jenkins", ["jenkins_billing"]],
  ["aws", ["aws_billing", "aws_access"]],
  ["azure", ["azure_billing"]],
  ["gcp", ["gcp_billing", "bigquery_jobs"]],
  ["snowflake", ["snowflake_usage"]],
];

describe("removing a connector that has companion syncables", () => {
  test.each(COMPANIONS)("%s takes its companions' schedule and items with it", async (id, more) => {
    const all = [id, ...more];
    for (const service of all) {
      fixture.localIndex.ensureConnectorSchedulerRegistration(service, 60_000, 1_700_000_000_000);
      fixture.localIndex.upsert({
        id: `${service}:1`,
        service,
        itemType: "file",
        name: "one",
        modifiedAt: 1,
      });
    }
    const unregistered: string[] = [];
    const ctx: ConnectorRpcHandlerContext = {
      rec: { serviceId: id },
      vault: fixture.vault,
      localIndex: fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: {
        unregister: (service: string): void => void unregistered.push(service),
        syncableFor: (): undefined => undefined,
      } as unknown as ConnectorRpcHandlerContext["syncScheduler"],
      connectorMesh: undefined,
      notify: fixture.notify,
    };
    const out = await handleConnectorRemove(ctx);
    expect(out.value).toMatchObject({ ok: true, itemsDeleted: all.length });
    expect(unregistered.sort()).toEqual([...all].sort());
  });
});

test("removing monday.com stops its child once the token is gone", async () => {
  fixture.localIndex.ensureConnectorSchedulerRegistration("monday", 60_000, 1_700_000_000_000);
  await fixture.vault.set("monday.api_token", "invented");
  let tokenAtStop: Promise<string | null> | undefined;
  await handleConnectorRemove({
    rec: { serviceId: "monday" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: undefined,
    connectorMesh: {
      restartServices: (ids: readonly string[]) => {
        expect(ids).toEqual(["monday"]);
        tokenAtStop = fixture.vault.get("monday.api_token");
      },
    } as unknown as ConnectorRpcHandlerContext["connectorMesh"],
    notify: fixture.notify,
  });
  expect(tokenAtStop).toBeDefined();
  expect(await tokenAtStop).toBeNull();
});

test("removing GitHub stops a supply-chain run first, then erases what it stored", async () => {
  const db = fixture.localIndex.getDatabase();
  fixture.localIndex.ensureConnectorSchedulerRegistration("github", 60_000, 1_700_000_000_000);
  const stopping = new AbortController();
  const store = supplyChainStore(db, stopping.signal);
  store.attempt("acme/web", 1);
  const steps: string[] = [];
  const syncable = {
    abortForRemoval: async () => {
      stopping.abort();
      steps.push("stopped");
    },
  };
  // As the scheduler does: a service that was taken out has no syncable any more.
  const registered = new Map([["supply_chain", syncable]]);
  const out = await handleConnectorRemove({
    rec: { serviceId: "github" },
    vault: fixture.vault,
    localIndex: fixture.localIndex,
    openUrl: async () => {},
    syncScheduler: {
      unregister: (id: string) => {
        if (registered.delete(id)) steps.push("unregistered");
      },
      syncableFor: (id: string) => registered.get(id),
    } as unknown as ConnectorRpcHandlerContext["syncScheduler"],
    connectorMesh: undefined,
    notify: fixture.notify,
  });
  expect(out.value).toMatchObject({ ok: true });
  // In this order the scheduler discards the stopped run instead of recording it as a success.
  expect(steps).toEqual(["unregistered", "stopped"]);
  expect(readRepoStates(db)).toEqual([]);
  // The run that was on its way can write nothing more.
  expect(() => store.attempt("acme/web", 2)).toThrow();
});
