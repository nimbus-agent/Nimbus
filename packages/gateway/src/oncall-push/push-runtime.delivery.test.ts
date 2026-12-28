import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSelfPerson } from "../agents/_lib/self-person.ts";
import { createStubVault, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { setGatewayEventBroadcast } from "../ipc/gateway-events.ts";
import { findPersonByCanonicalEmail } from "../people/person-store.ts";
import { DAY, nextLog, setupPushRuntimeTests } from "./testing/push-runtime.test-helpers.ts";

const own = setupPushRuntimeTests();
const { boot, assembleOncallPushRuntime } = own;

const T0 = Date.parse("2026-10-02T12:00:00.000Z");
const ME = "me@acme.example";

function seedP1(id: string): string {
  const ctx = syncTestContext(
    own.db,
    createStubVault({ "pagerduty.api_token": "tok" }),
    "pagerduty",
  );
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
  const me = findPersonByCanonicalEmail(own.db, ME);
  if (me === null) throw new Error("fixture: no person");
  return me.id;
}

test("run() drives the real pipeline end to end: default dispatch, brief stored, toast + event delivered, retry refused on ok", async () => {
  const meId = seedP1("PRT");
  writeFileSync(
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const toasts: [string, string][] = [];
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  let shown = 0;
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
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
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId2}"\n\n[oncall.push]\nenabled = true\n`,
  );
  live = false;
  const rt2 = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
    notifications,
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  live = true;
  await rt2.run("pagerduty");
  expect(rt2.store.get("pagerduty:PLW")?.delivery["toast"]?.outcome).toBe("delivered");
});

test("trigger logs a non-Error rejection as its string form", async () => {
  writeFileSync(join(own.configDir, "nimbus.toml"), "[oncall.push]\nenabled = true\n");
  const errs: Record<string, unknown>[] = [];
  const logged = nextLog();
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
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
    db: own.db,
    configDir: own.configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
  });
  const expected = (await resolveSelfPerson(own.db, {})).personId !== null;
  expect(await rt.identityResolved()).toBe(expected);
  expect(await rt.run("github")).toMatchObject({ skipped: "not_a_source" });
});

test("a run before settleChatopsPoster waits for it, then runs once (design: 2026-10-02-oncall-push-chatops-design.md § 4 boot race)", async () => {
  const meId = seedP1("PGATE");
  writeFileSync(
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    db: own.db,
    configDir: own.configDir,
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
    db: own.db,
    configDir: own.configDir,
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
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\nchatops_namespace = "project:pay"\n`,
  );
  const rt = assembleOncallPushRuntime({
    db: own.db,
    configDir: own.configDir,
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
  for (const rel of ["push-runtime.ts", "../platform/assemble/incident-boot.ts"]) {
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
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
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
    join(own.configDir, "nimbus.toml"),
    `[user]\nme_person_id = "${meId}"\n\n[oncall.push]\nenabled = true\n`,
  );
  const rt = assembleOncallPushRuntime({
    settleImmediately: true,
    db: own.db,
    configDir: own.configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => T0 - 1000,
  });
  await rt.run("pagerduty");
  expect(rt.store.get("pagerduty:PNB")?.briefMarkdown).not.toContain("## Proposed remediation");
});
