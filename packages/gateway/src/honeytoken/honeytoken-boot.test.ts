import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "pino";

import { setGuardContext } from "../guard/guard-context.ts";
import { setGuardStaleRepair } from "../guard/stale-repair.ts";
import { LocalIndex } from "../index/local-index.ts";
import { createMockVault } from "../vault/mock.ts";
import { bootOutboundChecks } from "./honeytoken-boot.ts";
import { HONEYTOKEN_SALT } from "./salt.ts";
import type { HoneytokenService } from "./service.ts";

let dir: string;
let db: Database;
const vault = createMockVault();
const stops: (() => void)[] = [];
const started: HoneytokenService[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-honeytoken-boot-"));
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => {
  for (const s of started.splice(0)) s.stop();
  for (const stop of stops.splice(0)) stop();
  setGuardContext(undefined);
  setGuardStaleRepair(undefined);
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<{ service: HoneytokenService; errors: string[] }> {
  const errors: string[] = [];
  const log = { info: () => {}, error: (...args: unknown[]) => errors.push(String(args.at(-1))) };
  const out = await bootOutboundChecks(
    db,
    vault,
    { configDir: dir, dataDir: dir },
    stops,
    log as unknown as Logger,
  );
  started.push(out.honeytokens);
  expect(out.guardSalt).toHaveLength(32);
  return { service: out.honeytokens, errors };
}

test("decoys are looked for from the start, and a key that is gone or damaged is said in the log", async () => {
  const first = await boot();
  expect(first.service.detection()).toBe("none_planted");
  await first.service.plant(join(dir, ".env"), ["github"]);

  const second = await boot();
  expect(second.service.detection()).toBe("on");
  expect(second.errors).toEqual([]);

  await vault.set(HONEYTOKEN_SALT, "c2hvcnQ=");
  const damaged = await boot();
  expect(damaged.service.detection()).toBe("off");
  expect(damaged.errors.join()).toContain("honeytoken detection is off");

  await vault.delete(HONEYTOKEN_SALT);
  expect((await boot()).service.detection()).toBe("off");
});
