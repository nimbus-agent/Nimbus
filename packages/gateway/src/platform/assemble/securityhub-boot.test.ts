// The real `createSchedulerWithMesh` registers Security Hub only when `[aws_security]` turns it on, and never in a
// demo-rooted gateway or against the org allowlist.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSchedulerHarness,
  type HarnessOptions,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { mapHubFinding } from "../../connectors/securityhub/hub-mapping.ts";
import { check } from "../../connectors/securityhub/testing/hub-findings.ts";
import { dbRun } from "../../db/write.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { registerSecurityHubSyncable } from "./aws-security-boot.ts";

const ID = "securityhub";
const ON = "[aws_security]\nsecurity_hub = true\n";
const OFF = "[aws_security]\nguardduty = true\n";
let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});
const boot = async (options: HarnessOptions): Promise<SchedulerHarness> => {
  h = await buildSchedulerHarness(options);
  return h;
};
const restart = (s: SchedulerHarness, toml: string, allowed = true): void => {
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), toml);
  registerSecurityHubSyncable({
    syncScheduler: { register: () => undefined },
    db: s.db,
    paths: s.paths,
    isConnectorAllowed: () => allowed,
  });
};
const statusOf = (s: SchedulerHarness) => s.localIndex.persistedConnectorStatuses(ID)[0];

test("switched on: a run every hour, and shutdown stops it", async () => {
  const s = await boot({ toml: ON });
  expect(s.out.syncScheduler.syncableFor(ID)?.defaultIntervalMs).toBe(60 * 60 * 1000);
  expect(s.out.syncShutdowns.securityHub).toBeDefined();
  expect(s.out.syncShutdowns.guardduty).toBeUndefined();
});

describe("nothing registers", () => {
  test.each([
    ["no section", {}],
    ["only GuardDuty is on", { toml: OFF }],
    ["a section with a mistake", { toml: `${ON}typo = 1\n` }],
    ["a demo gateway", { toml: ON, demo: true }],
    ["an org policy without it", { toml: ON, isConnectorAllowed: (id) => id !== ID }],
  ] satisfies [string, HarnessOptions][])("%s", async (_name, options) => {
    const s = await boot(options);
    expect(s.out.syncScheduler.syncableFor(ID)).toBeUndefined();
    expect(s.out.syncShutdowns.securityHub).toBeUndefined();
    expect(statusOf(s)).toBeUndefined();
  });
});

describe("findings nobody would notice the repair of", () => {
  const withFinding = async (): Promise<SchedulerHarness> => {
    const s = await boot({ toml: ON });
    const mapped = mapHubFinding(check(1), { nowMs: Date.now(), readRegion: "profile" });
    if (mapped.kind !== "finding") throw new Error(mapped.kind);
    upsertIndexedItem(s.db, mapped.row);
    dbRun(s.db, "UPDATE scheduler_state SET cursor = 'nimbus-hub1:x' WHERE service_id = ?", [ID]);
    return s;
  };
  const stored = (s: SchedulerHarness): unknown =>
    s.db
      .query(
        `SELECT (SELECT COUNT(*) FROM item WHERE service = 'securityhub') AS items,
                (SELECT cursor FROM scheduler_state WHERE service_id = 'securityhub') AS cursor`,
      )
      .get();

  test.each([
    ["switched off", OFF, true],
    ["the section is gone", "", true],
    ["the org policy does not admit it", ON, false],
  ] as const)("%s: deleted at the start, and read afresh later", async (_name, toml, allowed) => {
    const s = await withFinding();
    restart(s, toml, allowed);
    expect(stored(s)).toEqual({ items: 0, cursor: null });
  });

  test("still on, or a section with a mistake: nothing goes", async () => {
    const s = await withFinding();
    for (const toml of [ON, `${ON}typo = 1\n`]) restart(s, toml);
    expect(stored(s)).toEqual({ items: 1, cursor: "nimbus-hub1:x" });
  });
});

test("a pause its own check recorded is lifted at the next start", async () => {
  const s = await boot({ toml: ON });
  // The mistake comes before the credential, so no run ever starts the real `aws` command.
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), `${ON}typo = 1\n`);
  await writeConnectorSecret(s.vault, "aws", "profile", "default");
  await s.out.syncScheduler.forceSync(ID).catch(() => undefined);
  expect(statusOf(s)?.status).toBe("paused");
  await s.vault.delete("aws.profile");
  restart(s, ON);
  expect(statusOf(s)?.status).not.toBe("paused");
});
