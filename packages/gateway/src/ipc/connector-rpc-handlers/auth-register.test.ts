import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { LocalIndex } from "../../index/local-index.ts";
import { registerConnectorWithCompanions } from "./auth-register.ts";

let db: Database;
let index: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
});
afterEach(() => db.close());

const rows = () =>
  (
    db.query("SELECT service_id AS id FROM scheduler_state ORDER BY service_id").all() as {
      id: string;
    }[]
  ).map((r) => r.id);

describe("registerConnectorWithCompanions", () => {
  test.each([
    ["gitlab", ["gitlab", "gitlab_billing"]],
    ["bitbucket", ["bitbucket", "bitbucket_billing"]],
    ["jenkins", ["jenkins", "jenkins_billing"]],
    ["aws", ["aws", "aws_billing"]],
    ["azure", ["azure", "azure_billing"]],
    ["gcp", ["bigquery_jobs", "gcp", "gcp_billing"]],
  ] as const)("%s registers its cost syncs with it", (id, services) => {
    registerConnectorWithCompanions(index, id);
    expect(rows()).toEqual([...services]);
  });

  test("a connector with no companion registers alone", () => {
    registerConnectorWithCompanions(index, "linear");
    expect(rows()).toEqual(["linear"]);
  });
});
