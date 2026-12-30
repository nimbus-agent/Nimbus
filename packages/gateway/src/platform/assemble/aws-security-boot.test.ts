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
import { dbRun } from "../../db/write.ts";
import { putThreat, threatItemId } from "../../incident/testing/threats.test-helpers.ts";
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

describe("threats nobody watches any more", () => {
  const OFF = "[aws_security]\nguardduty = false\n";
  const restart = (s: SchedulerHarness, toml: string, allowed = true): void => {
    writeFileSync(join(s.paths.configDir, "nimbus.toml"), toml);
    registerGuarddutySyncable({
      syncScheduler: { register: () => undefined },
      db: s.db,
      paths: s.paths,
      isConnectorAllowed: () => allowed,
    });
  };
  const stateOf = (s: SchedulerHarness, n: number): unknown =>
    s.db
      .query<{ state: unknown }, [string]>(
        "SELECT json_extract(metadata, '$.state') AS state FROM item WHERE id = ?",
      )
      .get(threatItemId(n))?.state;
  const withThreats = async (): Promise<SchedulerHarness> => {
    const s = await boot({ toml: ON });
    putThreat(s.db, 1, Date.now());
    putThreat(s.db, 2, Date.now(), { metadata: { state: "archived" } });
    dbRun(s.db, "UPDATE scheduler_state SET cursor = 'nimbus-gd1:x' WHERE service_id = ?", [ID]);
    return s;
  };
  const cursorOf = (s: SchedulerHarness): unknown =>
    s.db
      .query<{ cursor: unknown }, [string]>(
        "SELECT cursor FROM scheduler_state WHERE service_id = ?",
      )
      .get(ID)?.cursor;

  test.each([
    ["switched off", OFF, true],
    ["the section is gone", "", true],
    ["the org policy does not admit it", ON, false],
  ] as const)("%s: closed at the start, and read afresh later", async (_name, toml, allowed) => {
    const s = await withThreats();
    restart(s, toml, allowed);
    expect([stateOf(s, 1), stateOf(s, 2)]).toEqual(["not_watched", "archived"]);
    expect(cursorOf(s)).toBeNull();
  });

  test("still on, or a section with a mistake: nothing is closed", async () => {
    const s = await withThreats();
    for (const toml of [ON, `${ON}typo = 1\n`]) restart(s, toml);
    expect(stateOf(s, 1)).toBe("open");
    expect(cursorOf(s)).toBe("nimbus-gd1:x");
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
