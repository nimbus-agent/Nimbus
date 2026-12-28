import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { getGuardContext, setGuardContext } from "../guard/guard-context.ts";
import {
  abortActiveGuardRebuild,
  endGuardRebuild,
  isGuardRebuildRunning,
  rebuildGuardFingerprints,
  tryBeginGuardRebuild,
} from "../guard/guard-rebuild.ts";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { dispatchGuardRpc, GuardRpcError, heldOrJob, newGuardRebuildState } from "./guard-rpc.ts";

let db: Database;
const notes: Array<{ method: string; payload: Record<string, unknown> }> = [];
const deps = () => ({
  db,
  notify: (method: string, payload: Record<string, unknown>) => notes.push({ method, payload }),
});

beforeEach(() => {
  notes.length = 0;
  db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  db.query(
    "INSERT INTO item (id, service, type, external_id, title, body, modified_at, synced_at) VALUES ('zd:1', 'zendesk', 'ticket', 'x', 'T', 'jane@cust.com', 1, 1)",
  ).run();
  setGuardContext({
    salt: new Uint8Array(32).fill(1),
    own: { domains: new Set(), addresses: new Set() },
  });
});

afterEach(() => {
  setGuardContext(undefined);
  db.close();
});

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof GuardRpcError) return e.message;
    throw e;
  }
  return "";
}

test("guard.status from mcp is refused; from cli it returns counts", () => {
  const state = newGuardRebuildState();
  expect(code(() => dispatchGuardRpc("guard.status", {}, "mcp", deps, state))).toContain(
    "ERR_GUARD_FORBIDDEN_CLIENT",
  );
  const out = dispatchGuardRpc("guard.status", undefined, "cli", deps, state);
  expect(out.kind).toBe("hit");
  if (out.kind === "hit")
    expect(out.value).toMatchObject({ builtAt: null, stale: false, markedItems: 0 });
});

test("guard.status is served to the editor; guard.rebuild is not", () => {
  const state = newGuardRebuildState();
  expect(dispatchGuardRpc("guard.status", {}, "editor", deps, state).kind).toBe("hit");
  expect(code(() => dispatchGuardRpc("guard.rebuild", {}, "editor", deps, state))).toContain(
    "ERR_GUARD_FORBIDDEN_CLIENT",
  );
  for (const k of ["unknown", "http", "chatops", "fleet", "push"] as const) {
    expect(code(() => dispatchGuardRpc("guard.rebuild", {}, k, deps, state))).toContain(
      "FORBIDDEN",
    );
  }
});

test("a method that is not guard.* is a miss", () => {
  expect(dispatchGuardRpc("panic.run", {}, "cli", deps, newGuardRebuildState()).kind).toBe("miss");
});

test("guard.rebuild runs as a job, notifies done, and a second one while running is refused", async () => {
  const state = newGuardRebuildState();
  const out = dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state);
  if (out.kind !== "hit") throw new Error("expected a hit");
  const { jobId } = out.value as { jobId: string };
  expect(code(() => dispatchGuardRpc("guard.rebuild", {}, "ui", deps, state))).toContain(
    "ERR_GUARD_REBUILD_RUNNING",
  );
  await state.registry.awaitJob(jobId);
  const done = notes.find((n) => n.method === "guard.rebuildDone");
  expect(done?.payload).toMatchObject({ jobId, items: 1, marked: 1 });
  expect(notes.some((n) => n.method === "guard.rebuildProgress")).toBe(true);
  // After it finished, another may start.
  const again = dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state);
  expect(again.kind).toBe("hit");
  if (again.kind === "hit") await state.registry.awaitJob((again.value as { jobId: string }).jobId);
});

test("guard.rebuild with no context is ERR_GUARD_NOT_READY and the flag stays clear", () => {
  setGuardContext(undefined);
  const state = newGuardRebuildState();
  expect(code(() => dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state))).toContain(
    "ERR_GUARD_NOT_READY",
  );
  expect(isGuardRebuildRunning()).toBe(false);
});

test("params are refused, and an unavailable index is reported", () => {
  const state = newGuardRebuildState();
  expect(code(() => dispatchGuardRpc("guard.status", { x: 1 }, "cli", deps, state))).toContain(
    "no params",
  );
  expect(code(() => dispatchGuardRpc("guard.status", {}, "cli", () => undefined, state))).toContain(
    "ERR_GUARD_UNAVAILABLE",
  );
});

test("guard.rebuildCancel aborts the running job and the rebuild can resume", async () => {
  const state = newGuardRebuildState();
  const out = dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state);
  if (out.kind !== "hit") throw new Error("expected a hit");
  const { jobId } = out.value as { jobId: string };
  const c = dispatchGuardRpc("guard.rebuildCancel", {}, "cli", deps, state);
  expect(c).toEqual({ kind: "hit", value: { cancelled: true } });
  await state.registry.awaitJob(jobId);
  expect(notes.find((n) => n.method === "guard.rebuildDone")?.payload).toMatchObject({
    jobId,
    complete: false,
  });
  expect(isGuardRebuildRunning()).toBe(false);
  expect(dispatchGuardRpc("guard.rebuildCancel", { jobId }, "ui", deps, state)).toEqual({
    kind: "hit",
    value: { cancelled: false },
  });
});

test("guard.rebuildCancel is an owner-write method and takes a string jobId", () => {
  const state = newGuardRebuildState();
  for (const k of ["editor", "mcp", "unknown"] as const) {
    expect(code(() => dispatchGuardRpc("guard.rebuildCancel", {}, k, deps, state))).toContain(
      "ERR_GUARD_FORBIDDEN_CLIENT",
    );
  }
  expect(
    code(() => dispatchGuardRpc("guard.rebuildCancel", { jobId: 3 }, "cli", deps, state)),
  ).toContain("jobId");
});

test("guard.rebuildCancel refuses an array, stray keys and a non-string jobId", () => {
  const state = newGuardRebuildState();
  for (const bad of [[], ["x"], { other: 1 }, { jobId: "a", other: 1 }, "str"]) {
    expect(code(() => dispatchGuardRpc("guard.rebuildCancel", bad, "cli", deps, state))).toContain(
      "guard.rebuildCancel takes",
    );
  }
});

test("guard.rebuildCancel without a job aborts whichever run holds the flag (the boot's)", () => {
  const held = tryBeginGuardRebuild();
  try {
    const state = newGuardRebuildState();
    expect(dispatchGuardRpc("guard.rebuildCancel", undefined, "cli", deps, state)).toEqual({
      kind: "hit",
      value: { cancelled: true },
    });
    expect(held?.signal.aborted).toBe(true);
    expect(code(() => dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state))).toContain(
      "may be the one started at boot",
    );
  } finally {
    endGuardRebuild();
  }
});

test("shutdown's abort stops an IPC rebuild job", async () => {
  const state = newGuardRebuildState();
  const out = dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state);
  if (out.kind !== "hit") throw new Error("expected a hit");
  expect(abortActiveGuardRebuild()).toBe(true);
  await state.registry.awaitJob((out.value as { jobId: string }).jobId);
  expect(notes.find((n) => n.method === "guard.rebuildDone")?.payload).toMatchObject({
    complete: false,
  });
});

test("guard.rebuild starts fresh: a stopped run's cursor is discarded", async () => {
  await rebuildGuardFingerprints(db, getGuardContext() as never, { batchSize: 1, budgetMs: 0 });
  const state = newGuardRebuildState();
  const out = dispatchGuardRpc("guard.rebuild", {}, "cli", deps, state);
  if (out.kind !== "hit") throw new Error("expected a hit");
  await state.registry.awaitJob((out.value as { jobId: string }).jobId);
  expect(notes.find((n) => n.method === "guard.rebuildDone")?.payload).toMatchObject({
    items: 1,
    complete: true,
  });
});

test("M6: the rebuild state is only the registry", () => {
  expect(Object.keys(newGuardRebuildState())).toEqual(["registry"]);
});

test("M7: heldOrJob fires on either signal and dispose detaches both listeners", () => {
  const job = new AbortController();
  const held = new AbortController();
  const a = heldOrJob(job.signal, held.signal);
  held.abort();
  expect(a.signal.aborted).toBe(true);
  a.dispose();

  const job2 = new AbortController();
  const held2 = new AbortController();
  const b = heldOrJob(job2.signal, held2.signal);
  b.dispose();
  job2.abort();
  held2.abort();
  expect(b.signal.aborted).toBe(false); // detached: a finished run is not reached by later aborts

  const pre = new AbortController();
  pre.abort();
  expect(heldOrJob(pre.signal, new AbortController().signal).signal.aborted).toBe(true);
});
