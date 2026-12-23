import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import type { LazyConnectorMesh } from "../connectors/lazy-mesh/index.ts";
import type { Syncable, SyncContext } from "../sync/types.ts";
import { registerLocalDataSyncables } from "./assemble-sync-registrations-local-data.ts";
import { registerMailSyncables } from "./assemble-sync-registrations-mail.ts";
import { registerSecuritySyncables } from "./assemble-sync-registrations-security.ts";

type MeshCalls = { phase3: number; apple: number };

/** A mesh that only counts the two `ensure*` hooks the moved registrations reach. */
function countingMesh(): { mesh: LazyConnectorMesh; calls: MeshCalls } {
  const calls: MeshCalls = { phase3: 0, apple: 0 };
  const mesh = {
    ensurePhase3BundleRunning: () => {
      calls.phase3 += 1;
      return Promise.resolve();
    },
    ensureAppleRunning: () => {
      calls.apple += 1;
      return Promise.resolve();
    },
  } as unknown as LazyConnectorMesh;
  return { mesh, calls };
}

function record(register: (s: { register: (x: Syncable) => void }, m: LazyConnectorMesh) => void): {
  ids: string[];
  syncables: Syncable[];
  calls: MeshCalls;
} {
  const syncables: Syncable[] = [];
  const { mesh, calls } = countingMesh();
  register({ register: (s) => void syncables.push(s) }, mesh);
  return { ids: syncables.map((s) => s.serviceId), syncables, calls };
}

/** A context whose every member answers "nothing configured", so a sync stops right after its ensure hook. */
function emptyCtx(): SyncContext {
  return new Proxy({}, { get: () => () => Promise.resolve(null) }) as unknown as SyncContext;
}

/** Runs each syncable's sync once and reports how the mesh hooks moved across that one call. */
async function hooksPerSync(syncables: Syncable[], calls: MeshCalls): Promise<MeshCalls[]> {
  const out: MeshCalls[] = [];
  for (const s of syncables) {
    const before = { ...calls };
    // What a sync does after its ensure hook is not under test; only that the hook ran.
    await s.sync(emptyCtx(), null).catch(() => undefined);
    out.push({ phase3: calls.phase3 - before.phase3, apple: calls.apple - before.apple });
  }
  return out;
}

describe("registerMailSyncables", () => {
  test("registers imap, fastmail, protonmail and apple, in that order, touching no mesh at registration", () => {
    const { ids, calls } = record(registerMailSyncables);
    expect(ids).toEqual(["imap", "fastmail", "protonmail", "apple"]);
    expect(calls).toEqual({ phase3: 0, apple: 0 });
  });

  test("imap, fastmail and protonmail start the phase-3 bundle on sync; apple starts the apple mesh", async () => {
    const { syncables, calls } = record(registerMailSyncables);
    expect(await hooksPerSync(syncables, calls)).toEqual([
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      // Apple ensures once per leg (mail, then calendar).
      { phase3: 0, apple: 2 },
    ]);
  });
});

describe("registerLocalDataSyncables", () => {
  test("registers localdb, storybook, dataprofile and great_expectations, in that order, touching no mesh at registration", () => {
    const { ids, calls } = record(registerLocalDataSyncables);
    expect(ids).toEqual(["localdb", "storybook", "dataprofile", "great_expectations"]);
    expect(calls).toEqual({ phase3: 0, apple: 0 });
  });

  test("every one of them starts the phase-3 bundle on sync, and never the apple mesh", async () => {
    const { syncables, calls } = record(registerLocalDataSyncables);
    expect(await hooksPerSync(syncables, calls)).toEqual([
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
    ]);
  });
});

describe("registerSecuritySyncables", () => {
  test("registers the scanners, firehydrant and okta, in that order, touching no mesh at registration", () => {
    const { ids, calls } = record((s, m) =>
      registerSecuritySyncables(s, () => m.ensurePhase3BundleRunning(), new Database(":memory:")),
    );
    expect(ids).toEqual(["semgrep", "wiz", "gitguardian", "firehydrant", "okta"]);
    expect(calls).toEqual({ phase3: 0, apple: 0 });
  });

  test("every one of them starts the phase-3 bundle on sync", async () => {
    const { syncables, calls } = record((s, m) =>
      registerSecuritySyncables(s, () => m.ensurePhase3BundleRunning(), new Database(":memory:")),
    );
    expect(await hooksPerSync(syncables, calls)).toEqual([
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
      { phase3: 1, apple: 0 },
    ]);
  });
});
