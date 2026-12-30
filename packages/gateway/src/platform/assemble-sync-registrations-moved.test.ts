import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { Syncable } from "../sync/types.ts";
import { registerDataPlatformSyncables } from "./assemble-sync-registrations-data-platform.ts";
import { registerLocalDataSyncables } from "./assemble-sync-registrations-local-data.ts";
import { registerMailSyncables } from "./assemble-sync-registrations-mail.ts";
import { registerSecuritySyncables } from "./assemble-sync-registrations-security.ts";

type Registrar = { register: (syncable: Syncable) => void };

const GROUPS: readonly [string, (to: Registrar) => void, readonly string[]][] = [
  ["mail", registerMailSyncables, ["imap", "fastmail", "protonmail", "apple"]],
  [
    "local data",
    registerLocalDataSyncables,
    ["localdb", "storybook", "dataprofile", "great_expectations"],
  ],
  [
    "security",
    (to) => registerSecuritySyncables(to, new Database(":memory:")),
    ["semgrep", "wiz", "gitguardian", "github_security", "firehydrant", "okta"],
  ],
  [
    "data platform",
    registerDataPlatformSyncables,
    [
      "dbt",
      "metabase",
      "snowflake",
      "tableau",
      "looker",
      "powerbi",
      "superset",
      "databricks",
      "mlflow",
    ],
  ],
];

test.each(GROUPS)("the %s connectors are registered in this order", (_name, register, ids) => {
  const got: string[] = [];
  register({ register: (s) => void got.push(s.serviceId) });
  expect(got).toEqual([...ids]);
});
