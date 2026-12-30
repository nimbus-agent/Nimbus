// The real `createSchedulerWithMesh` registers GuardDuty only when `[aws_security]` turns it on, and never in a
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
import { registerGuarddutySyncable } from "./aws-security-boot.ts";

const ID = "guardduty";
const ON = "[aws_security]\nguardduty = true\n";
let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});
const boot = async (options: HarnessOptions): Promise<SchedulerHarness> => {
  h = await buildSchedulerHarness(options);
  return h;
};
const statusOf = (s: SchedulerHarness) => s.localIndex.persistedConnectorStatuses(ID)[0];

test("switched on: a run every five minutes, and shutdown stops it", async () => {
  const s = await boot({ toml: ON });
  expect(s.out.syncScheduler.syncableFor(ID)?.defaultIntervalMs).toBe(5 * 60 * 1000);
  expect(s.out.syncShutdowns.guardduty).toBeDefined();
});

describe("nothing registers", () => {
  test.each([
    ["no section", {}],
    ["switched off", { toml: "[aws_security]\nguardduty = false\n" }],
    ["a section with a mistake", { toml: `${ON}typo = 1\n` }],
    ["a demo gateway", { toml: ON, demo: true }],
    ["an org policy without it", { toml: ON, isConnectorAllowed: (id) => id !== ID }],
  ] satisfies [string, HarnessOptions][])("%s", async (_name, options) => {
    const s = await boot(options);
    expect(s.out.syncScheduler.syncableFor(ID)).toBeUndefined();
    expect(s.out.syncShutdowns.guardduty).toBeUndefined();
    expect(statusOf(s)).toBeUndefined();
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
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), ON);
  registerGuarddutySyncable({
    syncScheduler: { register: () => undefined },
    db: s.db,
    paths: s.paths,
    isConnectorAllowed: () => true,
  });
  expect(statusOf(s)?.status).not.toBe("paused");
});
