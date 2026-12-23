// Phase 12 Wave 4 (I73): the real `createSchedulerWithMesh` registers the Okta access review only when `[access_review]`
// turns Okta on, and never in a demo-rooted gateway or against the org allowlist.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildSchedulerHarness,
  type HarnessOptions,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import { writeConnectorSecret } from "../../connectors/connector-vault.ts";
import { readOktaAccess } from "../../okta-access/read.ts";
import { oktaAccessStore } from "../../okta-access/store.ts";
import {
  type OktaHarness,
  oktaHarness,
  saml,
  signIn,
} from "../../okta-access/testing/okta-org.test-helpers.ts";
import { oktaAccessWatchOf, registerOktaAccessSyncable } from "./okta-access-boot.ts";

const ID = "okta_access";
const ON = "[access_review]\nokta = true\n";
let h: SchedulerHarness | undefined;
let okta: OktaHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  okta?.db.close();
  okta = undefined;
});
const boot = async (options: HarnessOptions): Promise<SchedulerHarness> => {
  h = await buildSchedulerHarness(options);
  return h;
};
const statusOf = (s: SchedulerHarness) => s.localIndex.persistedConnectorStatuses(ID)[0];
const again = (s: SchedulerHarness, toml: string) => {
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), toml);
  return registerOktaAccessSyncable({
    syncScheduler: { register: () => undefined },
    db: s.db,
    paths: s.paths,
    isConnectorAllowed: () => true,
    notifications: { show: async () => {} },
  });
};
const store = (s: SchedulerHarness) =>
  oktaAccessStore(s.db, new AbortController().signal).begin("https://acme.okta.com");

test("turned on: the sync, every six hours, and shutdown stops it; AWS stays off", async () => {
  const s = await boot({ toml: ON });
  expect(s.out.syncScheduler.syncableFor(ID)?.defaultIntervalMs).toBe(6 * 60 * 60 * 1000);
  expect(s.out.syncShutdowns.oktaAccess).toBeDefined();
  expect(s.out.syncShutdowns.awsAccess).toBeUndefined();
});

describe("nothing registers", () => {
  test.each([
    ["no section", {}],
    ["only AWS turned on", { toml: "[access_review]\naws = true\n" }],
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
  store(s);
  again(s, `${ON}typo = 1\n`);
  expect(readOktaAccess(s.db)).toBeDefined();
  again(s, "[access_review]\naws = true\n");
  expect(readOktaAccess(s.db)).toBeUndefined();
});

test("turned off in a running gateway, the next run erases and pauses; turned on again, a start lifts it", async () => {
  const s = await boot({ toml: ON });
  store(s);
  writeFileSync(join(s.paths.configDir, "nimbus.toml"), "[access_review]\nokta = false\n");
  await writeConnectorSecret(s.vault, "okta", "org_url", "https://acme.okta.com");
  await writeConnectorSecret(s.vault, "okta", "token", "t");
  await s.out.syncScheduler.forceSync(ID).catch(() => undefined);
  expect(readOktaAccess(s.db)).toBeUndefined();
  expect(statusOf(s)?.status).toBe("paused");
  await s.vault.delete("okta.token");
  expect(again(s, ON)).toBeDefined();
  expect(statusOf(s)?.status).not.toBe("paused");
});

test("the notification is shown once the section reads, and only a shown one is remembered", async () => {
  const x = oktaHarness([saml("0oa1", [{ id: "00u1" }, { id: "00u2" }])]);
  okta = x;
  await x.syncFor(30, () => x.log.push(signIn("0oa1", "00u1", x.now)));
  const shown: string[] = [];
  const watch = (config: Parameters<typeof oktaAccessWatchOf>[1], works: boolean) =>
    oktaAccessWatchOf(x.db, config, {
      show: async (_title, body) => void shown.push(body),
      delivers: works,
    })(oktaAccessStore(x.db, new AbortController().signal), x.now);
  const noticed = () => x.state()?.apps[0]?.noticedAt;
  await watch(() => ({ kind: "error", message: "typo" }), true);
  expect(shown).toEqual([]);
  await watch(() => ({ kind: "ok", config: x.config }), false);
  expect(noticed()).toBeNull();
  shown.length = 0;
  await watch(() => ({ kind: "ok", config: x.config }), true);
  expect(shown).toHaveLength(1);
  expect(noticed()).toBe(x.now);
});
