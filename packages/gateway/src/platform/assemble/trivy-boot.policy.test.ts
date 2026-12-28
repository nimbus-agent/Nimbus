// I22 (PR #2430 review): Trivy egresses to its registries, so the org connector allowlist governs it
// exactly as it governs a catalog connector. A `[policy.connectors] allow` that omits `trivy` leaves
// it unregistered, with no scheduler row and no runner; one that names it, or no policy, registers it.
import { afterEach, describe, expect, it } from "bun:test";
import {
  buildSchedulerHarness,
  type SchedulerHarness,
} from "../../../test/helpers/scheduler-mesh-harness.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import { registerTrivySyncable } from "./trivy-boot.ts";

let h: SchedulerHarness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

const ENABLED = "[trivy]\nenabled = true\n";
/** The I22 predicate's shape over a signed `allow` list. */
const allowOnly =
  (...ids: string[]) =>
  (serviceId: string): boolean =>
    ids.includes(serviceId);

describe("createSchedulerWithMesh: the org connector allowlist governs Trivy (I22)", () => {
  it("an allow list that omits trivy: not registered, no scheduler row, no runner", async () => {
    h = await buildSchedulerHarness({
      toml: ENABLED,
      withUserMcpCanConfine: true,
      isConnectorAllowed: allowOnly("github"),
    });
    expect(h.out.syncScheduler.syncableFor("trivy")).toBeUndefined();
    expect(h.localIndex.persistedConnectorStatuses("trivy")).toHaveLength(0);
    expect(h.out.syncShutdowns.trivy).toBeUndefined();
  });

  it("an allow list that names trivy: registered", async () => {
    h = await buildSchedulerHarness({
      toml: ENABLED,
      withUserMcpCanConfine: true,
      isConnectorAllowed: allowOnly("github", "trivy"),
    });
    expect(h.out.syncScheduler.syncableFor("trivy")?.serviceId).toBe("trivy");
    expect(h.out.syncShutdowns.trivy).toBeDefined();
  });

  it("no policy (every connector allowed): registered", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED, withUserMcpCanConfine: true });
    expect(h.out.syncScheduler.syncableFor("trivy")?.serviceId).toBe("trivy");
  });
});

describe("registerTrivySyncable asks the allowlist before anything else", () => {
  const sandbox: SandboxRunner = {
    platform: "linux",
    spawn: () => {
      throw new Error("not spawned");
    },
    isFullyActive: () => true,
    degradedReason: () => null,
    canConfine: () => null,
  };

  it("a blocked trivy: no row, no syncable, no runner; the predicate is asked of `trivy`", async () => {
    h = await buildSchedulerHarness({ toml: ENABLED });
    const asked: string[] = [];
    const registered: string[] = [];
    const runner = registerTrivySyncable({
      syncScheduler: { register: (c) => registered.push(c.serviceId) },
      localIndex: { ensureConnectorSchedulerRegistration: (id) => registered.push(`row:${id}`) },
      paths: h.paths,
      sandboxRunner: sandbox,
      db: h.db,
      isConnectorAllowed: (id) => {
        asked.push(id);
        return false;
      },
    });
    expect(runner).toBeUndefined();
    expect(registered).toEqual([]);
    expect(asked).toEqual(["trivy"]);
  });
});
