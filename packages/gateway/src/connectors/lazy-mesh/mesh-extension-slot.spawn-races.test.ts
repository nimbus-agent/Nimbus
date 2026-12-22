import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ExtensionRunGrantError } from "../../extensions/run-grant-error.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { createMockVault } from "../../vault/mock.ts";
import { getConnectorHealth } from "../health.ts";
import { extensionMeshKey } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import {
  codeOf,
  EXTENSION_ID,
  harness,
  SERVICE_ID,
  setupMeshExtensionSlotTests,
  slots,
} from "./testing/mesh-extension-slot.test-helpers.ts";

const fixture = setupMeshExtensionSlotTests();
const { openDbs, makePaths } = fixture;

describe("mesh:ext: slot", () => {
  test("a listing during the previous child's late disconnect (explicit stop) does not prepare until it resolves", async () => {
    let release: () => void = () => {};
    const late = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({ disconnect: (i) => (i === 0 ? late : Promise.resolve()) });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    expect(h.prepareCalls).toBe(1);
    // Auto-update's shape: stop with the id still listed. The stop is NOT awaited, so the listing
    // below races the old child's disconnect.
    const stopped = fixture.mesh.stopExtensionClient(EXTENSION_ID);
    await Bun.sleep(0);
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    const listing = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(20);
    expect(h.prepareCalls).toBe(1);
    expect(h.clients).toHaveLength(1);
    release();
    await stopped;
    expect(Object.keys((await listing) ?? {})).toEqual(["ext_foo_echo"]);
    expect(h.prepareCalls).toBe(2);
    expect(h.clients).toHaveLength(2);
  });

  test("a listing during an IDLE teardown's late disconnect does not prepare until it resolves", async () => {
    let release: () => void = () => {};
    const late = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({ disconnect: (i) => (i === 0 ? late : Promise.resolve()) });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      inactivityMs: 5,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    const deadline = Date.now() + 5_000;
    while ((h.clients[0]?.disconnectCalls ?? 0) === 0 && Date.now() < deadline) {
      await Bun.sleep(5);
    }
    expect(h.clients[0]?.disconnectCalls).toBe(1);
    const listing = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(20);
    expect(h.prepareCalls).toBe(1);
    release();
    expect(Object.keys((await listing) ?? {})).toEqual(["ext_foo_echo"]);
    expect(h.prepareCalls).toBe(2);
  });

  test("a stop landing DURING the wait for the previous child stages nothing: no prepareSpawn", async () => {
    const { promise: late, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ disconnect: (i) => (i === 0 ? late : Promise.resolve()) });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    const firstStop = fixture.mesh.stopExtensionClient(EXTENSION_ID);
    await Bun.sleep(0);
    const listing = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    // Auto-update's shape again, now while the listing is waiting: the id stays listed.
    const secondStop = fixture.mesh.stopExtensionClient(EXTENSION_ID);
    release();
    await Promise.all([firstStop, secondStop]);
    // Still listed, so it is not "not registered": the listing says it was stopped, retry.
    expect(await codeOf(listing)).toBe("ERR_EXTENSION_RUN_STOPPED");
    expect(h.prepareCalls).toBe(1);
    expect(h.clients).toHaveLength(1);
    // The next listing re-prepares normally.
    expect(Object.keys((await fixture.mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(h.prepareCalls).toBe(2);
  });

  test("a withdrawal landing DURING the wait for the previous child stages nothing", async () => {
    const { promise: late, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ disconnect: (i) => (i === 0 ? late : Promise.resolve()) });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await fixture.mesh.listExtensionTools(SERVICE_ID);
    const stopped = fixture.mesh.stopExtensionClient(EXTENSION_ID);
    await Bun.sleep(0);
    const listing = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    h.setListed([]);
    release();
    await stopped;
    expect(await listing).toBeUndefined();
    expect(h.prepareCalls).toBe(1);
  });

  test("withdrawal re-check: an id unlisted while prepareSpawn is in flight creates no client", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ prepare: () => held });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const pending = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    expect(h.prepareCalls).toBe(1);
    h.setListed([]);
    release();
    expect(await pending).toBeUndefined();
    expect(h.clients).toHaveLength(0);
    expect(h.discards).toBe(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
  });

  test("a stop with NO withdrawal during an in-flight spawn creates no client; the next list re-prepares", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ prepare: () => held });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const pending = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    expect(h.prepareCalls).toBe(1);
    // Auto-update's shape: the tree is swapped and the client stopped, the id still listed.
    await fixture.mesh.stopExtensionClient(EXTENSION_ID);
    release();
    expect(await codeOf(pending)).toBe("ERR_EXTENSION_RUN_STOPPED");
    expect(h.clients).toHaveLength(0);
    expect(h.discards).toBe(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(false);
    expect(slots(fixture.mesh).get(extensionMeshKey(SERVICE_ID))?.client).toBeUndefined();

    expect(Object.keys((await fixture.mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(h.prepareCalls).toBe(2);
    expect(h.clients).toHaveLength(1);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(true);
  });

  test("disconnect() during an in-flight spawn creates no client", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ prepare: () => held });
    const m = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    fixture.mesh = m;
    const pending = m.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    expect(h.prepareCalls).toBe(1);
    await m.disconnect();
    release();
    expect(await codeOf(pending)).toBe("ERR_EXTENSION_RUN_STOPPED");
    expect(h.clients).toHaveLength(0);
    expect(slots(m).has(extensionMeshKey(SERVICE_ID))).toBe(false);
  });

  test("a stop of ANOTHER extension does not abort this one's in-flight spawn", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const h = harness({ prepare: () => held });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    const pending = fixture.mesh.listExtensionTools(SERVICE_ID);
    await Bun.sleep(0);
    await fixture.mesh.stopExtensionClient("some-other-ext");
    release();
    expect(Object.keys((await pending) ?? {})).toEqual(["ext_foo_echo"]);
    expect(fixture.mesh.isExtensionRunning(EXTENSION_ID)).toBe(true);
  });

  test("a refused prepareSpawn followed by a successful retry: error, then healthy", async () => {
    const healthDb = new Database(":memory:");
    openDbs.push(healthDb);
    LocalIndex.ensureSchema(healthDb);
    const h = harness({
      refuse: (call) =>
        call === 1
          ? new ExtensionRunGrantError("ERR_EXTENSION_RUN_TREE_CHANGED", "tree digest changed")
          : undefined,
    });
    fixture.mesh = new LazyConnectorMesh(makePaths(), createMockVault(), {
      healthDb,
      extensionSlots: h.source,
      createExtensionClient: h.createExtensionClient,
    });
    await expect(fixture.mesh.listExtensionTools(SERVICE_ID)).rejects.toBeInstanceOf(
      ExtensionRunGrantError,
    );
    expect(getConnectorHealth(healthDb, SERVICE_ID).state).toBe("error");

    expect(Object.keys((await fixture.mesh.listExtensionTools(SERVICE_ID)) ?? {})).toEqual([
      "ext_foo_echo",
    ]);
    expect(h.prepareCalls).toBe(2);
    const snap = getConnectorHealth(healthDb, SERVICE_ID);
    expect(snap.state).toBe("healthy");
    expect(snap.lastError).toBeUndefined();
  });
});
