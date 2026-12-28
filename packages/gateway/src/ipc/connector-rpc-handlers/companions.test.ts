import { expect, test } from "bun:test";

import {
  CONNECTOR_SERVICE_IDS,
  type ConnectorServiceId,
  credentialsReusedFrom,
} from "../../connectors/connector-catalog.ts";
import type { SyncScheduler } from "../../sync/scheduler.ts";
import { SHARED_CREDENTIAL_GRANTS } from "../../sync/sync-capabilities.ts";
import { reinstateConnectorSync, withCompanions } from "./companions.ts";

test("a connector goes with the syncs that use its credentials; most have none", () => {
  expect(withCompanions("gcp")).toEqual(["gcp_billing", "bigquery_jobs", "gcp"]);
  expect(withCompanions("slack")).toEqual(["slack"]);
  expect(withCompanions("constructor")).toEqual(["constructor"]);
});

test("a sign-in brings every one of them back; without a scheduler it does nothing", () => {
  const back: string[] = [];
  const scheduler = { reinstate: (id: string) => back.push(id) } as unknown as SyncScheduler;
  reinstateConnectorSync(scheduler, "gitlab");
  expect(back).toEqual(["gitlab_billing", "gitlab"]);
  expect(() => reinstateConnectorSync(undefined, "gitlab")).not.toThrow();
});

/** Connectors in their own right on another one's credential: removing that one leaves them. */
const INDEPENDENT: readonly ConnectorServiceId[] = [
  "athena",
  "bigquery",
  "cloud_logging",
  "cloudwatch",
  "sagemaker",
  "vertex_ai",
];

test("a sync on another connector's credential may read it, and goes with that connector", () => {
  const grants: Partial<Record<ConnectorServiceId, readonly ConnectorServiceId[]>> =
    SHARED_CREDENTIAL_GRANTS;
  for (const id of CONNECTOR_SERVICE_IDS) {
    const owner = credentialsReusedFrom(id);
    if (owner === undefined) continue;
    expect({ id, grants: grants[id] }).toEqual({ id, grants: [owner] });
    const goes = withCompanions(owner).includes(id);
    expect({ id, goes }).toEqual({ id, goes: !INDEPENDENT.includes(id) });
  }
});
