// The ONE binding between packages/gateway and packages/ui (which may not import gateway source).
// It drives the REAL rpc over REAL rows (the demo seed and page, plus a failed row from the store's
// own writer), then requires the committed UI fixture to have the SAME SHAPE. Regenerate with
// UPDATE_ONCALL_FIXTURE=1 after an intended shape change; the desktop tests then run on the new
// shape. Values are compared only for shape, since the brief text carries real dates.
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fireDemoPage, seedDemoCorpus } from "../demo/seed.ts";
import { engineForConfigDir } from "../incident/__fixtures__/test-engine.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import {
  assembleOncallPushRuntime as assembleRuntime,
  type OncallPushBootDeps,
  type OncallPushRuntime,
} from "../oncall-push/push-runtime.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import { dispatchOncallPushRpc } from "./oncall-push-rpc.ts";

const FIXTURE = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "ui",
  "test",
  "fixtures",
  "oncall-pushed.json",
);
const FIXED_EPOCH = 1_790_000_000_000;

let dbs: Database[] = [];
let roots: string[] = [];
// Every runtime a test assembles is stopped, so its live `enabled` reader never outlives it.
const runtimes: OncallPushRuntime[] = [];
function assembleOncallPushRuntime(deps: OncallPushBootDeps): OncallPushRuntime {
  const rt = assembleRuntime(deps);
  runtimes.push(rt);
  return rt;
}

afterEach(() => {
  for (const rt of runtimes.splice(0)) rt.stop();
  setGatewayEventBroadcast(undefined);
  for (const d of dbs) d.close();
  for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  dbs = [];
  roots = [];
});

/**
 * A value's type tree: what the desktop depends on, without the volatile values. It does NOT guard a
 * field that is null in every fixture row: that is checked only as null. Every `delivery` entry is one
 * `SinkOutcome` shape (`outcome`, optional `reason`, `at`), which the ok row already exercises with a
 * `reason` present.
 */
function shape(v: unknown): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.map(shape);
  if (typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, shape(x)]),
    );
  }
  return typeof v;
}

/** Times re-based onto FIXED_EPOCH, so a regenerated fixture differs only where the shape did. */
function normalize(v: unknown, nowMs: number): unknown {
  if (Array.isArray(v)) return v.map((x) => normalize(x, nowMs));
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        (k === "createdAt" || k === "retriedAt" || k === "at") && typeof x === "number"
          ? FIXED_EPOCH + (x - nowMs)
          : normalize(x, nowMs),
      ]),
    );
  }
  return v;
}

async function call(
  method: string,
  params: unknown,
  ctx: Parameters<typeof dispatchOncallPushRpc>[2],
) {
  const out = await dispatchOncallPushRpc(method, params, ctx);
  if (out.kind !== "hit") throw new Error(`miss: ${method}`);
  return out.value;
}

test("the UI fixture has the shape the real oncall.pushedList / pushedGet return", async () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-oncall-contract-"));
  roots.push(root);
  const configDir = join(root, "config");
  const dataDir = join(root, "data");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  dbs.push(db);
  const nowMs = Date.now();
  await seedDemoCorpus(db, { configDir, dataDir, nowMs });
  const rt = assembleOncallPushRuntime({
    records: engineForConfigDir(db, configDir, () => nowMs),
    db,
    configDir,
    notifications: { show: () => {} },
    logger: { error: () => {} },
    now: () => nowMs,
    settleImmediately: true,
  });
  // The REAL `oncall.briefPushed` notification, captured off the gateway's own broadcast seam.
  const captured: { method: string; params: Record<string, unknown> }[] = [];
  setGatewayEventBroadcast((method, params) => captured.push({ method, params }));
  const fired = await fireDemoPage(db, rt, configDir, nowMs);
  setGatewayEventBroadcast(undefined);
  const pushedEvent = captured.find(
    (c) => (c.params as { kind?: unknown }).kind === "oncall.briefPushed",
  );
  if (pushedEvent === undefined) throw new Error("fireDemoPage broadcast no oncall.briefPushed");
  // The pushed_brief row's real writer. No incident is indexed for it, so title and service are
  // null: the desktop's null-handling is exercised from the fixture too.
  rt.store.insert(
    "pagerduty:PCONTRACTFAIL",
    { status: "failed", sessionId: null, failureCode: "timeout: no brief in 30000ms" },
    nowMs + 60_000,
  );
  // A retried failure, via the store's own writer, so `retriedAt` is a real number on this row.
  rt.store.applyRetry(
    "pagerduty:PCONTRACTFAIL",
    { status: "failed", sessionId: null, failureCode: "timeout: no brief in 30000ms" },
    nowMs + 120_000,
  );
  // A failed push still records what each sink did; the real writer, so `delivery` is realistic.
  rt.store.recordDelivery("pagerduty:PCONTRACTFAIL", "event", {
    outcome: "delivered",
    at: nowMs + 121_000,
  });
  rt.store.recordDelivery("pagerduty:PCONTRACTFAIL", "toast", {
    outcome: "skipped",
    reason: "no brief to show",
    at: nowMs + 121_000,
  });
  const ctx = { runtime: rt };
  const live = normalize(
    {
      list: await call("oncall.pushedList", { limit: 50 }, ctx),
      getOk: await call("oncall.pushedGet", { incidentId: fired.incidentId }, ctx),
      getFailed: await call("oncall.pushedGet", { incidentId: "pagerduty:PCONTRACTFAIL" }, ctx),
      getMissing: await call("oncall.pushedGet", { incidentId: "pagerduty:NOPE" }, ctx),
      event: {
        method: pushedEvent.method,
        params: { ...pushedEvent.params, ts: FIXED_EPOCH },
      },
    },
    nowMs,
  );
  if (process.env["UPDATE_ONCALL_FIXTURE"] === "1") {
    writeFileSync(FIXTURE, `${JSON.stringify(live, null, 2)}\n`);
  }
  const committed: unknown = JSON.parse(readFileSync(FIXTURE, "utf8"));
  // Phase 10 IC3 added three CLI-facing diagnostics to `oncall.pushedList` (the sources whose records may be
  // pushed, whether records are assembled automatically, and the last run's not-pushed counts). The desktop
  // does not read them and its fixture does not model them; every key the desktop DOES read is still compared.
  const withoutCliDiagnostics = (v: unknown): unknown => {
    const o = v as { list: Record<string, unknown> };
    const { sources: _s, incidentEngineEnabled: _e, lastRun: _l, ...list } = o.list;
    return { ...o, list };
  };
  expect(shape(withoutCliDiagnostics(live))).toEqual(shape(committed));
  // The values the desktop tests rely on, pinned so a regenerated fixture cannot quietly lose them.
  const list = (
    live as { list: { briefs: { incidentId: string; service: unknown; retriedAt: unknown }[] } }
  ).list;
  expect(list.briefs.map((b) => b.incidentId)).toEqual([
    "pagerduty:PCONTRACTFAIL",
    fired.incidentId,
  ]);
  expect(typeof list.briefs[0]?.retriedAt).toBe("number"); // retried failure
  expect(list.briefs[1]?.retriedAt).toBeNull(); // never retried
  expect(list.briefs[1]?.service).toBe("payment-service"); // the MAPPED case, from the real brief
}, 60_000);
