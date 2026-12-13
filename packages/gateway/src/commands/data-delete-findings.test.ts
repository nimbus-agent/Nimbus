import { expect, test } from "bun:test";
import { memVault, newIndex } from "../../test/fixtures/data-test-helpers.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { countSecurityFindings } from "../security/findings/finding-store.ts";
import { runDataDelete } from "./data-delete.ts";

test("nimbus data delete removes the service's security findings and advisories", async () => {
  const idx = newIndex();
  const put = (service: string, type: string, id: string, metadata: Record<string, unknown>) =>
    upsertIndexedItem(idx.rawDb, {
      service,
      type,
      externalId: id,
      title: "t",
      modifiedAt: 1,
      syncedAt: 1,
      metadata,
    });
  put("snyk", "vulnerability", "v1", { severity: "High", advisory_ids: ["CVE-2024-1"] });
  put("sonarqube", "code_issue", "s1", {
    type: "VULNERABILITY",
    severity: "MAJOR",
    status: "OPEN",
  });
  expect(countSecurityFindings(idx.rawDb)).toBe(2);
  await runDataDelete({ service: "snyk", dryRun: false, vault: memVault(), index: idx });
  expect(countSecurityFindings(idx.rawDb)).toBe(1);
  const adv = idx.rawDb.query("SELECT COUNT(*) AS n FROM security_finding_advisory").get() as {
    n: number;
  };
  expect(adv.n).toBe(0);
});
