// Phase 12 Wave 4 (I71): the real `createSchedulerWithMesh` registers the access review only when `[access_review]`
// turns AWS on, and never in a demo-rooted gateway or against the org allowlist.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSchedulerHarness,
  type HarnessOptions,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import { readAccessState } from "../../access/read.ts";
import { accessStore } from "../../access/store.ts";
import { allow, arn, harness } from "../../access/testing/access-sync.test-helpers.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { accessWatchOf, registerAccessSyncable } from "./access-boot.ts";

const ID = "aws_access";
const ON = "[access_review]\naws = true\n";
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
const again = (s: SchedulerHarness, toml: string) => {
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), toml);
  return registerAccessSyncable({
    syncScheduler: { register: () => undefined },
    db: s.db,
    paths: s.paths,
    isConnectorAllowed: () => true,
    notifications: { show: async () => {} },
  });
};

test("turned on: the sync, every six hours, and shutdown stops it", async () => {
  const s = await boot({ toml: ON });
  expect(s.out.syncScheduler.syncableFor(ID)?.defaultIntervalMs).toBe(6 * 60 * 60 * 1000);
  expect(s.out.syncShutdowns.awsAccess).toBeDefined();
});

describe("nothing registers", () => {
  test.each([
    ["no section", {}],
    ["turned off", { toml: "[access_review]\naws = false\n" }],
    ["a section with a mistake", { toml: `${ON}typo = 1\n` }],
    ["a demo gateway", { toml: ON, demo: true }],
    ["an org policy without it", { toml: ON, isConnectorAllowed: (id) => id !== ID }],
  ] satisfies [string, HarnessOptions][])("%s", async (_name, options) => {
    const s = await boot(options);
    expect(s.out.syncScheduler.syncableFor(ID)).toBeUndefined();
    expect(statusOf(s)).toBeUndefined();
  });
});

test("turning it off erases what was stored; a mistake in the section does not", async () => {
  const s = await boot({ toml: ON });
  accessStore(s.db, new AbortController().signal).begin("123456789012", 1);
  again(s, `${ON}typo = 1\n`);
  expect(readAccessState(s.db)).toBeDefined();
  again(s, "[access_review]\naws = false\n");
  expect(readAccessState(s.db)).toBeUndefined();
});

test("a pause its own check recorded is lifted at the next start", async () => {
  const s = await boot({ toml: ON });
  // The mistake comes before the credential, so no run ever starts the real `aws` command.
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), `${ON}typo = 1\n`);
  await writeConnectorSecret(s.vault, "aws", "profile", "default");
  await s.out.syncScheduler.forceSync(ID).catch(() => undefined);
  expect(statusOf(s)?.status).toBe("paused");
  await s.vault.delete("aws.profile");
  expect(again(s, ON)).toBeDefined();
  expect(statusOf(s)?.status).not.toBe("paused");
});

test("the notification is shown once the section reads, and only a shown one is remembered", async () => {
  const x = harness(
    {
      roles: [{ name: "app", attached: ["p"] }],
      policies: [{ name: "p", document: allow("s3:*") }],
    },
    { [arn("policy/p")]: { s3: null } },
  );
  try {
    await x.syncFor(31);
    const shown: string[] = [];
    const store = accessStore(x.db, new AbortController().signal);
    const look = (reads: boolean, delivers: boolean) =>
      accessWatchOf(
        x.db,
        () => (reads ? { kind: "ok", config: x.config } : { kind: "error", message: "a mistake" }),
        { show: async (title) => void shown.push(title), delivers },
      )(store, x.now);
    await look(false, true);
    expect(shown).toEqual([]);
    await look(true, false);
    expect(readAccessState(x.db)?.run.noticeAt).toBeNull();
    await look(true, true);
    expect(readAccessState(x.db)?.run.noticeAt).toBe(x.now);
  } finally {
    x.db.close();
  }
});
