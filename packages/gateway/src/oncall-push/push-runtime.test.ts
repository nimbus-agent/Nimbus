import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { engineForConfigDir } from "../incident/__fixtures__/test-engine.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import { findPersonByCanonicalEmail } from "../people/person-store.ts";
import {
  assembleOncallPushRuntime as assembleRuntime,
  type OncallPushBootDeps,
  type OncallPushRuntime,
} from "./push-runtime.ts";
import { PushStore } from "./push-store.ts";

const DAY = 86_400_000;

let db: Database;
let configDir: string;
const logs: string[] = [];
/** Resolves when the logger is next called; fails (never passes) if that takes over 5s. */
function nextLog(): { signal: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {};
  const signal = new Promise<void>((res, rej) => {
    // Ref'd, and cleared once the logger answers. An unref'd guard is inert exactly when it is
    // needed: if the logger is never called, nothing else is ref'd, and under Bun 1.3 on Windows an
    // unref'd timer never fires then — the file hung at 100% CPU instead of failing after 5 s.
    const guard = setTimeout(() => rej(new Error("logger was never called within 5s")), 5000);
    resolve = () => {
      clearTimeout(guard);
      res();
    };
  });
  return { signal, resolve };
}
let onLog: () => void = () => {};
const boot = (now = 1000) =>
  assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: {
      error: (_o, m) => {
        logs.push(m);
        onLog();
      },
    },
    now: () => now,
  });

beforeEach(() => {
  db = createMemoryIndexDb();
  configDir = mkdtempSync(join(tmpdir(), "oncall-push-rt-"));
  logs.length = 0;
  onLog = () => {};
});
// Every runtime a test assembles is stopped, so its live `enabled` reader never outlives it.
const runtimes: OncallPushRuntime[] = [];
function assembleOncallPushRuntime(
  deps: Omit<OncallPushBootDeps, "records"> & { readonly records?: OncallPushBootDeps["records"] },
): OncallPushRuntime {
  const rt = assembleRuntime({
    ...deps,
    records: deps.records ?? engineForConfigDir(deps.db, deps.configDir, deps.now ?? Date.now),
  });
  runtimes.push(rt);
  return rt;
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.stop();
  db.close();
  rmSync(configDir, { recursive: true, force: true });
});

test("no config → disabled, and the boot reconcile leaves no enabled_at", () => {
  const rt = boot();
  expect(rt.isEnabled()).toBe(false);
  expect(rt.store.enabledAt()).toBeNull();
});

test("enabled → boot stamps enabled_at = boot time (spec § 4.1)", () => {
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(boot(4242).store.enabledAt()).toBe(4242);
});

test("a disabled boot clears a prior enabled_at", () => {
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  boot(1);
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  expect(boot(2).store.enabledAt()).toBeNull();
});

test("enabled is live: a nimbus.toml edit turns push on and off with no restart (role-packs § 5.9)", async () => {
  let now = 1_000;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => now,
    checkMs: 60_000,
  });
  expect("enabled" in rt.config).toBe(false);
  expect((await rt.run("pagerduty")).skipped).toBe("disabled");

  now = 2_000;
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(rt.isEnabled()).toBe(true);
  // Reconciled at the change, not at boot: the runner never sees "enabled" with no row.
  expect(rt.store.enabledAt()).toBe(2_000);
  expect((await rt.run("pagerduty")).skipped).toBe("identity_unresolved");

  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  expect((await rt.run("pagerduty")).skipped).toBe("disabled");
  expect(rt.store.enabledAt()).toBeNull();
});

test("the injected version decides when enabled is re-read; stop() is idempotent and freezes it", () => {
  let version = 7;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    version: () => version,
  });
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  expect(rt.isEnabled()).toBe(false); // the version did not move, so nothing is re-read
  version = 8;
  expect(rt.isEnabled()).toBe(true);
  rt.stop();
  rt.stop();
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  version = 9;
  expect(rt.isEnabled()).toBe(true);
});

test("trigger never throws, even if the run rejects — the rejection is logged", async () => {
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  const rt = boot();
  // A real failure: the run's first store read (enabledAt) throws on a closed database.
  db.close();
  const logged = nextLog();
  onLog = logged.resolve;
  expect(() => rt.trigger("pagerduty")).not.toThrow();
  await logged.signal;
  expect(logs).toContain("[oncall.push] run failed");
  db = createMemoryIndexDb(); // afterEach closes it
});

test("boot prunes rows past retention even when push is DISABLED; a recent row survives", () => {
  const now = 400 * DAY;
  const seed = new PushStore(db);
  const failed = { status: "failed", sessionId: null, failureCode: "timeout: x" } as const;
  seed.insert("pagerduty:OLD", failed, now - 91 * DAY);
  seed.insert("pagerduty:NEW", failed, now - 89 * DAY);
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = false\n");
  const rt = boot(now);
  expect(rt.isEnabled()).toBe(false);
  expect(rt.store.get("pagerduty:OLD")).toBeNull();
  expect(rt.store.get("pagerduty:NEW")).not.toBeNull();
});

test("identityResolved reads [user] me_person_id like agents.oncall does", async () => {
  writeFileSync(join(configDir, "nimbus.toml"), '[user]\nme_person_id = "person-1"\n');
  expect(await boot().identityResolved()).toBe(true);
});

const T0 = Date.parse("2026-10-02T12:00:00.000Z");
const ME = "me@acme.example";

function seedP1(id: string): string {
  const ctx = syncTestContext(db, createStubVault({ "pagerduty.api_token": "tok" }), "pagerduty");
  syncPagerdutyIncidentItems(
    ctx,
    [
      {
        id,
        status: "triggered",
        title: `inc ${id}`,
        priority: { name: "P1" },
        created_at: new Date(T0).toISOString(),
        updated_at: new Date(T0).toISOString(),
        service: { id: "PSVC" },
        assignments: [{ assignee: { id: "U1", type: "user", email: ME } }],
      },
    ],
    new Date(T0 - DAY).toISOString(),
    T0,
    new Map(),
  );
  const me = findPersonByCanonicalEmail(db, ME);
  if (me === null) throw new Error("fixture: no person");
  return me.id;
}

test("run() drives the real pipeline end to end: default dispatch, brief stored, toast + event delivered, retry refused on ok", async () => {
  const meId = seedP1("PRT");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const toasts: [string, string][] = [];
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: {
      show: (t, b) => {
        toasts.push([t, b]);
      },
    },
    logger: { error: () => {} },
    // Boot BEFORE the incident opened, so it is newer than enabled_at (spec § 4.1).
    now: () => T0 - 1000,
  });
  const events: Record<string, unknown>[] = [];
  setGatewayEventBroadcast((_m, p) => events.push(p));
  try {
    expect(await rt.run("pagerduty")).toEqual({ selected: 1, ok: 1, failed: 0, notPushed: {} });
  } finally {
    setGatewayEventBroadcast(undefined);
  }
  expect(rt.store.get("pagerduty:PRT")?.status).toBe("ok");
  expect(rt.store.get("pagerduty:PRT")?.briefMarkdown).toContain("## Gaps");
  expect(toasts).toEqual([
    ["Nimbus on-call", "inc PRT — brief ready: nimbus oncall pushed pagerduty:PRT"],
  ]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    kind: "oncall.briefPushed",
    payload: { incidentId: "pagerduty:PRT", status: "ok" },
  });
  await expect(rt.retry("pagerduty:PRT")).rejects.toMatchObject({
    code: "ERR_ONCALL_PUSH_NOT_FAILED",
  });
  expect(await rt.identityResolved()).toBe(true);
});

test("a notification service that does not deliver records the toast skipped; no throw", async () => {
  const meId = seedP1("PSK");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  let shown = 0;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: {
      delivers: false,
      show: () => {
        shown += 1;
      },
    },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  await rt.run("pagerduty");
  expect(shown).toBe(0);
  expect(rt.store.get("pagerduty:PSK")?.delivery["toast"]?.outcome).toBe("skipped");
});

test("delivers is read LIVE at delivery time, not snapshotted at construction (both directions)", async () => {
  const meId = seedP1("PLV");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  // Starts TRUE (an OS service whose probe is still pending), flips FALSE after construction (the
  // probe resolved unavailable) — a snapshot would still say true and attempt the toast.
  let live = true;
  let shown = 0;
  const notifications = {
    get delivers(): boolean {
      return live;
    },
    show: (): void => {
      shown += 1;
    },
  };
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications,
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  live = false;
  await rt.run("pagerduty");
  expect(shown).toBe(0);
  expect(rt.store.get("pagerduty:PLV")?.delivery["toast"]?.outcome).toBe("skipped");

  // Other direction: constructed while false, flipped true before the run → delivered.
  const meId2 = seedP1("PLW");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId2}"\n\n[oncall.push]\nenabled = true\n`,
  );
  live = false;
  const rt2 = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications,
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  live = true;
  await rt2.run("pagerduty");
  expect(rt2.store.get("pagerduty:PLW")?.delivery["toast"]?.outcome).toBe("delivered");
});

test("trigger logs a non-Error rejection as its string form", async () => {
  writeFileSync(join(configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  const errs: Record<string, unknown>[] = [];
  const logged = nextLog();
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: {
      error: (o) => {
        errs.push(o);
        logged.resolve();
      },
    },
    now: () => 1000,
  });
  // Make the run reject with a NON-Error: the first store read throws a string.
  (rt.store as { enabledAt: () => number | null }).enabledAt = () => {
    throw "plain failure";
  };
  rt.trigger("pagerduty");
  await logged.signal;
  expect(errs).toEqual([{ err: "plain failure" }]);
});

test("with a [user] override, identity resolves", async () => {
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]
me_person_id = "person-1"
`,
  );
  const rt = boot();
  expect(await rt.identityResolved()).toBe(true);
});

test("without a [user] override and the default clock, identity agrees with resolveSelfPerson", async () => {
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
  });
  const expected = (await resolveSelfPerson(db, {})).personId !== null;
  expect(await rt.identityResolved()).toBe(expected);
  expect(await rt.run("github")).toMatchObject({ skipped: "not_a_source" });
});

test("a run before settleChatopsPoster waits for it, then runs once (design: 2026-10-02-oncall-push-chatops-design.md § 4 boot race)", async () => {
  const meId = seedP1("PGATE");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  expect(rt.chatopsSinkState()).toBe("pending");
  const p = rt.run("pagerduty");
  // An ungated run finishes well inside this window, so with the gate's `await` deleted this race
  // resolves "ran". That is the red-proof. With the gate it can only be "held".
  const first = await Promise.race([
    p.then(() => "ran" as const),
    Bun.sleep(1500).then(() => "held" as const),
  ]);
  expect(first).toBe("held");
  expect(rt.store.get("pagerduty:PGATE")).toBeNull();
  rt.settleChatopsPoster(undefined);
  expect(rt.chatopsSinkState()).toBe("none");
  expect(await p).toEqual({ selected: 1, ok: 1, failed: 0, notPushed: {} });
  expect(rt.store.get("pagerduty:PGATE")?.status).toBe("ok");
});

test("retry waits for the gate too", async () => {
  const rt = assembleOncallPushRuntime({
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
  });
  const r = rt.retry("pagerduty:NONE");
  const first = await Promise.race([
    r.then(
      () => "ran" as const,
      () => "ran" as const,
    ),
    Bun.sleep(200).then(() => "held" as const),
  ]);
  expect(first).toBe("held");
  rt.settleChatopsPoster(undefined);
  await expect(r).rejects.toMatchObject({ code: "ERR_ONCALL_PUSH_NOT_FOUND" });
});

test("settling records bound vs none, and a second settle throws", () => {
  const a = assembleOncallPushRuntime({
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
  });
  a.settleChatopsPoster(async () => 1);
  expect(a.chatopsSinkState()).toBe("bound");
  expect(() => a.settleChatopsPoster(undefined)).toThrow(/already settled/);
});

test("settleImmediately starts settled with no poster", () => {
  expect(boot().chatopsSinkState()).toBe("none");
  expect(() => boot().settleChatopsPoster(undefined)).toThrow(/already settled/);
});

test("a run settled with a poster posts the headline through it and records delivered", async () => {
  const meId = seedP1("PCHAT");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\nchatops_namespace = "project:pay"\n`,
  );
  const rt = assembleOncallPushRuntime({
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  const texts: string[] = [];
  rt.settleChatopsPoster(async (t) => {
    texts.push(t);
    return 1;
  });
  await rt.run("pagerduty");
  expect(texts).toHaveLength(1);
  // Real writer: PSVC is unmapped to a Nimbus service, so the PagerDuty id is the service label.
  expect(texts[0]?.split("\n")[0]).toBe("P1 · PSVC — inc PCHAT");
  expect(rt.store.get("pagerduty:PCHAT")?.delivery["chatops"]?.outcome).toBe("delivered");
});

test("the cascade's depends_on provider THROWS on a malformed block (never an empty map): the push then says the ranking is unavailable", () => {
  for (const rel of ["push-runtime.ts", "../platform/assemble.ts"]) {
    const src = readFileSync(join(import.meta.dir, rel), "utf8");
    const at = src.indexOf("dependsOn: () =>", src.indexOf("incidentRpcCtx = {") + 1); // not the remediation's
    expect(at).toBeGreaterThan(-1);
    const clause = src.slice(at, at + 200);
    expect(clause).toContain("loadDependsOnMap(");
    expect(clause).not.toContain("loadServiceConfigsOrEmpty");
  }
});

test("IC5b: a bound top-proposal listing reaches the pushed brief; unbound, none; it binds once", async () => {
  const meId = seedP1("PTP");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  const asked: string[] = [];
  rt.bindTopProposal((recordId) => {
    asked.push(recordId);
    return {
      recordId,
      id: "prp_0123456789abcdef",
      kind: "acknowledge",
      toolId: "pd_incident_acknowledge",
      reversibility: "irreversible",
      confidence: null,
      expiresAtMs: T0 + DAY,
    };
  });
  expect(() => rt.bindTopProposal(() => null)).toThrow("already bound");
  await rt.run("pagerduty");
  expect(asked).toHaveLength(1);
  expect(rt.store.get("pagerduty:PTP")?.briefMarkdown).toContain(
    "nimbus oncall pushed pagerduty:PTP --remediate",
  );
});

test("IC5b: with no listing bound, a push carries no proposal", async () => {
  const meId = seedP1("PNB");
  writeFileSync(
    join(configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  await rt.run("pagerduty");
  expect(rt.store.get("pagerduty:PNB")?.briefMarkdown).not.toContain("## Proposed remediation");
});
