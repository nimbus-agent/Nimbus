import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { PushStore } from "./push-store.ts";
import { DAY, nextLog, setupPushRuntimeTests } from "./testing/push-runtime.test-helpers.ts";

const own = setupPushRuntimeTests();
const { logs, boot, assembleOncallPushRuntime } = own;

test("no config → disabled, and the boot reconcile leaves no enabled_at", () => {
  const rt = boot();
  expect(rt.isEnabled()).toBe(false);
  expect(rt.store.enabledAt()).toBeNull();
});

test("enabled → boot stamps enabled_at = boot time (spec § 4.1)", () => {
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(boot(4242).store.enabledAt()).toBe(4242);
});

test("a disabled boot clears a prior enabled_at", () => {
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  boot(1);
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  expect(boot(2).store.enabledAt()).toBeNull();
});

test("enabled is live: a nimbus.toml edit turns push on and off with no restart (role-packs § 5.9)", async () => {
  let now = 1_000;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => now,
    checkMs: 60_000,
  });
  expect("enabled" in rt.config).toBe(false);
  expect((await rt.run("pagerduty")).skipped).toBe("disabled");

  now = 2_000;
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(rt.isEnabled()).toBe(true);
  // Reconciled at the change, not at boot: the runner never sees "enabled" with no row.
  expect(rt.store.enabledAt()).toBe(2_000);
  expect((await rt.run("pagerduty")).skipped).toBe("identity_unresolved");

  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  expect((await rt.run("pagerduty")).skipped).toBe("disabled");
  expect(rt.store.enabledAt()).toBeNull();
});

test("the injected version decides when enabled is re-read; stop() is idempotent and freezes it", () => {
  let version = 7;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    version: () => version,
  });
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(rt.isEnabled()).toBe(false); // the version did not move, so nothing is re-read
  version = 8;
  expect(rt.isEnabled()).toBe(true);
  rt.stop();
  rt.stop();
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  version = 9;
  expect(rt.isEnabled()).toBe(true);
});

test("trigger never throws, even if the run rejects — the rejection is logged", async () => {
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  const rt = boot();
  // A real failure: the run's first store read (enabledAt) throws on a closed database.
  own.db.close();
  const logged = nextLog();
  own.onLog = logged.resolve;
  expect(() => rt.trigger("pagerduty")).not.toThrow();
  await logged.signal;
  expect(logs).toContain("[oncall.push] run failed");
  own.db = createMemoryIndexDb(); // afterEach closes it
});

test("boot prunes rows past retention even when push is DISABLED; a recent row survives", () => {
  const now = 400 * DAY;
  const seed = new PushStore(own.db);
  const failed = { status: "failed", sessionId: null, failureCode: "timeout: x" } as const;
  seed.insert("pagerduty:OLD", failed, now - 91 * DAY);
  seed.insert("pagerduty:NEW", failed, now - 89 * DAY);
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  const rt = boot(now);
  expect(rt.isEnabled()).toBe(false);
  expect(rt.store.get("pagerduty:OLD")).toBeNull();
  expect(rt.store.get("pagerduty:NEW")).not.toBeNull();
});

test("identityResolved reads [user] me_person_id like agents.oncall does", async () => {
  writeFileSync(join(own.configDir, "nimbus.toml"), '[user]\nme_person_id = "person-1"\n');
  expect(await boot().identityResolved()).toBe(true);
});
