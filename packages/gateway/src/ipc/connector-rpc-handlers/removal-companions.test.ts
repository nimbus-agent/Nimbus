import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createRpcFixture, type RpcFixture } from "../../../test/helpers/rpc-harness.ts";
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
  ["aws", ["aws_billing"]],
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
