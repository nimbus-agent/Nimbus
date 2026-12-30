import { describe, expect, test } from "bun:test";

import { makeInMemoryVault } from "../../../test/helpers/in-memory-vault.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { ensureGithubCircleCiSchedulerCompanions } from "./index-boot.ts";

const COMPANIONS = [
  "github_billing",
  "github_security",
  "gitlab_billing",
  "bitbucket_billing",
  "jenkins_billing",
  "aws_billing",
  "azure_billing",
  "gcp_billing",
  "bigquery_jobs",
] as const;

async function registeredWith(
  secrets: ReadonlyArray<readonly [Parameters<typeof writeConnectorSecret>[1], string, string]>,
): Promise<string[]> {
  const db = openMigratedMemoryDb();
  try {
    const index = new LocalIndex(db);
    const vault = makeInMemoryVault();
    for (const [service, key, value] of secrets) {
      await writeConnectorSecret(vault, service, key as never, value);
    }
    await ensureGithubCircleCiSchedulerCompanions(index, vault);
    return COMPANIONS.filter((id) => index.persistedConnectorStatuses(id).length === 1);
  } finally {
    db.close();
  }
}

describe("ensureGithubCircleCiSchedulerCompanions, the syncs without a sign-in of their own", () => {
  test("registers none of them with an empty vault", async () => {
    expect(await registeredWith([])).toEqual([]);
  });

  test("registers each one once its own connector's credential exists", async () => {
    expect(
      await registeredWith([
        ["github", "pat", "p"],
        ["gitlab", "pat", "p"],
        ["bitbucket", "email", "owner@example.com"],
        ["bitbucket", "api_token", "t"],
        ["jenkins", "base_url", "https://jenkins.example.com"],
        ["jenkins", "username", "u"],
        ["jenkins", "api_token", "t"],
        ["aws", "profile", "default"],
        ["azure", "tenant_id", "t"],
        ["azure", "client_id", "c"],
        ["azure", "client_secret", "s"],
        ["gcp", "auth_source", "gcloud"],
        ["gcp", "project_id", "proj"],
      ]),
    ).toEqual([...COMPANIONS]);
  });
});
