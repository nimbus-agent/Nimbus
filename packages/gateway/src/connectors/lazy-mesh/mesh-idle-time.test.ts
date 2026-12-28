import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";

import { createMockVault } from "../../vault/mock.ts";
import { claimSlot } from "./connector-spawns/slot-occupy.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import type { LazyMcpSlot, MeshSpawnContext } from "./slot.ts";
import { makePaths } from "./testing/mesh-obsidian-grant.test-helpers.ts";

const IDLE = 300_000;
const KEY = LAZY_MESH.jira;

/** The parts of the mesh a spawner and a tool call reach. */
interface Inner {
  lazySlots: Map<string, LazyMcpSlot>;
  lazySlot(key: string): LazyMcpSlot;
  getLazyClient(key: string): MCPClient | undefined;
  clearLazyIdle(key: string): void;
  scheduleLazyDisconnect(key: string): void;
  stopLazyClient(key: string): Promise<void>;
  detachLazyClient(key: string): Promise<void>;
}

let dir: string;
let mesh: Inner;
let slot: LazyMcpSlot;
let stopped: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-mesh-idle-"));
  jest.useFakeTimers();
  stopped = 0;
  mesh = new LazyConnectorMesh(makePaths(dir), createMockVault(), {
    inactivityMs: IDLE,
  }) as unknown as Inner;
  slot = mesh.lazySlot(KEY);
  slot.client = {
    disconnect: () => {
      stopped += 1;
      return Promise.resolve();
    },
  } as unknown as MCPClient;
  mesh.scheduleLazyDisconnect(KEY);
});

afterEach(() => {
  jest.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** What a listing does with a slot that already runs a client. */
const claim = (): unknown => claimSlot(mesh as unknown as MeshSpawnContext, KEY);

describe("the idle time of a connector's program", () => {
  test("without use it stops after one idle time", () => {
    jest.advanceTimersByTime(IDLE - 1);
    expect(stopped).toBe(0);
    jest.advanceTimersByTime(1);
    expect(stopped).toBe(1);
    expect(mesh.lazySlots.size).toBe(0);
  });

  test("the end of a call starts it again", () => {
    jest.advanceTimersByTime(IDLE - 10);
    slot.drain.bump();
    slot.drain.drop();
    jest.advanceTimersByTime(IDLE - 1);
    expect(stopped).toBe(0);
    jest.advanceTimersByTime(1);
    expect(stopped).toBe(1);
  });

  test("only the last of several calls does", () => {
    slot.drain.bump();
    slot.drain.bump();
    jest.advanceTimersByTime(IDLE - 10);
    slot.drain.drop();
    jest.advanceTimersByTime(20);
    slot.drain.drop();
    jest.advanceTimersByTime(IDLE - 1);
    expect(stopped).toBe(0);
    jest.advanceTimersByTime(1);
    expect(stopped).toBe(1);
  });

  test("a call longer than the idle time keeps its client, also for a caller that comes meanwhile", () => {
    slot.drain.bump();
    jest.advanceTimersByTime(3 * IDLE);
    expect(claim()).toBeUndefined();
    slot.drain.drop();
    expect(mesh.getLazyClient(KEY)).toBe(slot.client);
    jest.advanceTimersByTime(IDLE - 1);
    expect(stopped).toBe(0);
    jest.advanceTimersByTime(1);
    expect(stopped).toBe(1);
  });

  test.each(["stopLazyClient", "detachLazyClient"] as const)(
    "%s during a call ends the client after it, and leaves no timer and no slot",
    async (end) => {
      slot.drain.bump();
      const ended = mesh[end](KEY);
      expect(stopped).toBe(0);
      slot.drain.drop();
      await ended;
      expect(stopped).toBe(1);
      expect(slot.idleTimer).toBeUndefined();
      expect(mesh.lazySlots.size).toBe(0);
    },
  );
});
