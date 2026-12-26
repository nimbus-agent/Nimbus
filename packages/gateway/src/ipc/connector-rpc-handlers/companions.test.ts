import { expect, test } from "bun:test";

import type { SyncScheduler } from "../../sync/scheduler.ts";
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
